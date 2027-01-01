import { access, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  keeps,
  notifications,
  programMedia,
  qualityRules,
  settings,
  storages,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { planRetention } from '@mirune/shared/domain';
import { waitForLockWaiter, withRecording } from '@mirune/shared/testing';
import { redisKeys } from '@mirune/shared/queue';
import { createStorageMarkerGuard } from '../../adapters/storage-marker';
import { DAY, GB, type World, startWorld } from '../../testing/world';
import { keepRenewing, tryAcquireLock } from './lock';
import { applyAutoKeeps, autoKeepCandidates } from './rules';
import {
  type CapacityMeasurement,
  type RetentionOptions,
  deleteConverted,
  loadCandidates,
  refreshStorageUsage,
  runRetention,
} from './retention';

/*
 * 自動削除の結合テスト：本物のPostgres・Redisと、実ファイルを置いた一時ディレクトリ。
 * 完了条件「保持期間と空き容量で消え、保存済みは消えない」と、実行の安全策（リング・置き場の外に触らない、
 * 判定のあとに保存された番組は消さない）を確かめる。
 */

let world: World;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
});

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const row = async (mediaId: number) => {
  const [media] = await world.db.select().from(programMedia).where(eq(programMedia.id, mediaId));
  if (media === undefined) throw new Error('行がない');
  return media;
};
const kinds = async () => (await world.db.select().from(notifications)).map((n) => n.kind).sort();
/** 保存する利用者。いなければ作る */
const saveUser = async () => {
  const [existing] = await world.db.select().from(users);
  if (existing !== undefined) return existing;
  const [user] = await world.db
    .insert(users)
    .values({ login: 'tomo@example.com', displayName: 'Tomo' })
    .returning();
  if (user === undefined) throw new Error('利用者を作れなかった');
  return user;
};
const keep = async (programId: number) => {
  await saveUser();
  await world.db.insert(keeps).values({ programId });
};

/** 空きが少ない置き場。消した変換版の大きさ（DBの値）ぶんだけ空きが増える */
function lowSpace(freeBytes: number, totalBytes = 100 * GB): RetentionOptions {
  return {
    measure: async (db): Promise<CapacityMeasurement> => {
      const [freed] = await db
        .select({ bytes: sql<string>`coalesce(sum(${programMedia.sizeBytes}), 0)` })
        .from(programMedia)
        .where(and(eq(programMedia.kind, 'converted'), sql`${programMedia.deletedAt} is not null`));
      return {
        capacity: { freeBytes: freeBytes + Number(freed?.bytes ?? 0), totalBytes },
        source: 'filesystem',
      };
    },
  };
}
const plentyOfSpace: RetentionOptions = {
  measure: () =>
    Promise.resolve({
      capacity: { freeBytes: 90 * GB, totalBytes: 100 * GB },
      source: 'filesystem',
    }),
};

describe('保持期間', () => {
  it('期限を過ぎた変換版だけを、本体とサムネイルごと消し、行はexpiredで残す', async () => {
    const old = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    const fresh = await world.addConverted({ expiresAt: new Date(Date.now() + 5 * DAY) });
    await world.db
      .update(storages)
      .set({ usedBytes: 4 * GB })
      .where(eq(storages.id, world.archiveId));

    const summary = await runRetention(world.deps(), 'maintenance', plentyOfSpace);

    expect(summary).toMatchObject({ deleted: 1, rejected: 0, failed: 0, dryRun: false });
    expect(await exists(old.path)).toBe(false);
    expect(await exists(old.thumbnailPath)).toBe(false);
    expect(await exists(fresh.path)).toBe(true);
    expect(await exists(fresh.thumbnailPath)).toBe(true);
    const oldRow = await row(old.mediaId);
    expect(oldRow.status).toBe('expired');
    expect(oldRow.deletedAt).not.toBeNull();
    expect((await row(fresh.mediaId)).status).toBe('ready');
    const [archive] = await world.db
      .select()
      .from(storages)
      .where(eq(storages.id, world.archiveId));
    expect(archive?.usedBytes).toBe(2 * GB);
  });

  it('シークバーのストーリーボードも、実体と一緒に消す。残る実体のものは消さない', async () => {
    const old = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    const fresh = await world.addConverted({ expiresAt: new Date(Date.now() + 5 * DAY) });
    const sidecars = (path: string) => [
      path.replace(/\.ts$/, '.sb.json'),
      path.replace(/\.ts$/, '.sb-0.jpg'),
      path.replace(/\.ts$/, '.sb-1.jpg'),
    ];
    for (const file of [...sidecars(old.path), ...sidecars(fresh.path)]) await writeFile(file, 'x');

    await runRetention(world.deps(), 'maintenance', plentyOfSpace);

    for (const file of sidecars(old.path)) expect(await exists(file), file).toBe(false);
    for (const file of sidecars(fresh.path)) expect(await exists(file), file).toBe(true);
  });
  it('保存済みは、期限を過ぎていても、空き容量が足りなくても消さない', async () => {
    const kept = await world.addConverted({
      expiresAt: new Date(Date.now() - 30 * DAY),
      quality: 'long',
    });
    await keep(kept.programId);
    const summary = await runRetention(world.deps(), 'maintenance', lowSpace(1 * GB));
    expect(summary.deleted).toBe(0);
    expect(await exists(kept.path)).toBe(true);
    expect((await row(kept.mediaId)).status).toBe('ready');
  });

  it('期限が入っていない既存の行は、局の保持期間（なければルール）で埋める。そのパスでは消さない', async () => {
    const plain = await world.addConverted({ expiresAt: null });
    const ruled = await world.addConverted({ expiresAt: null, name: 'ガイアの夜明け' });
    await world.db.insert(qualityRules).values({
      priority: 1,
      matchKind: 'keyword',
      pattern: 'ガイア',
      retentionDays: 60,
    });
    await runRetention(world.deps(), 'maintenance', plentyOfSpace);
    const [a, b] = [await row(plain.mediaId), await row(ruled.mediaId)];
    const daysFromEnd = (r: typeof a) =>
      ((r.expiresAt?.getTime() ?? 0) - (r.recordedTo?.getTime() ?? 0)) / DAY;
    expect(daysFromEnd(a)).toBe(14);
    expect(daysFromEnd(b)).toBe(60);
    expect(a.status).toBe('ready');
  });

  it('空き容量の確認（capacity）だけでは、足りていれば期限切れも消さない（維持の時刻に消す）', async () => {
    const old = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    const summary = await runRetention(world.deps(), 'capacity', plentyOfSpace);
    expect(summary.deleted).toBe(0);
    expect(await exists(old.path)).toBe(true);
  });

  it('ファイルがすでになくても、成功として状態を直す。途中で止まった削除のやり直しも同じ', async () => {
    const gone = await world.addConverted({
      expiresAt: new Date(Date.now() - DAY),
      withoutFile: true,
    });
    const half = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    // 本体だけ消えて、行がreadyのまま残った状態（削除の途中で止まった）
    await rm(half.path);
    const summary = await runRetention(world.deps(), 'maintenance', plentyOfSpace);
    expect(summary.deleted).toBe(2);
    expect((await row(gone.mediaId)).status).toBe('expired');
    expect((await row(half.mediaId)).status).toBe('expired');
    expect(await exists(half.thumbnailPath)).toBe(false);
  });
});

describe('空き容量', () => {
  it('しきい値まで戻る分だけ、画質によらず古い順に消す。保存済みは残す', async () => {
    // 空き1GB / 100GB（1%）、しきい値5%（5GB）。あと4GB戻す = 2GB × 2本
    const t = (days: number) => new Date(Date.now() - days * DAY);
    const high = await world.addConverted({ quality: 'high', recordedFrom: t(9) });
    const standardOld = await world.addConverted({ quality: 'standard', recordedFrom: t(8) });
    const longNew = await world.addConverted({ quality: 'long', recordedFrom: t(1) });
    const longOld = await world.addConverted({ quality: 'long', recordedFrom: t(5) });
    const keptLong = await world.addConverted({ quality: 'long', recordedFrom: t(20) });
    await keep(keptLong.programId);

    const summary = await runRetention(world.deps(), 'capacity', lowSpace(1 * GB));

    expect(summary).toMatchObject({ deleted: 2, belowThreshold: true });
    expect((await row(high.mediaId)).status).toBe('deleted');
    expect((await row(standardOld.mediaId)).status).toBe('deleted');
    for (const fixture of [longOld, longNew, keptLong]) {
      expect((await row(fixture.mediaId)).status).toBe('ready');
      expect(await exists(fixture.path)).toBe(true);
    }
    expect(await exists(high.path)).toBe(false);
    expect(await exists(high.thumbnailPath)).toBe(false);
    // 戻ったので、足りないという通知は出ない。空き容量が少なくなったという通知は出る
    expect(await kinds()).toEqual(['low_space']);
  });

  it('保存済みしか残っていなくて戻せないときは、何も消さず、通知する', async () => {
    const a = await world.addConverted();
    await keep(a.programId);
    const summary = await runRetention(world.deps(), 'capacity', lowSpace(1 * GB));
    expect(summary.deleted).toBe(0);
    expect(await kinds()).toEqual(['low_space', 'low_space_shortfall']);
  });

  it('retention.enabledがfalseなら、判定だけして消さない', async () => {
    const old = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    const low = await world.addConverted({ quality: 'long' });
    await writeSetting(world.db, 'retention.enabled', false);
    const summary = await runRetention(world.deps(), 'capacity', lowSpace(1 * GB));
    expect(summary).toMatchObject({ dryRun: true, deleted: 0 });
    expect(summary.plan?.actions.length).toBeGreaterThan(0);
    for (const fixture of [old, low]) {
      expect(await exists(fixture.path)).toBe(true);
      expect((await row(fixture.mediaId)).status).toBe('ready');
    }
    // 空き容量の通知は出す（何も消さないことも本文に書く）
    const [note] = await world.db.select().from(notifications);
    expect(note?.message).toContain('削除は行いません');
  });

  it('1回の上限に当たったら、そこで止めて通知し、残りは次の実行で消す', async () => {
    const olds = [];
    for (let i = 0; i < 5; i += 1) {
      olds.push(await world.addConverted({ expiresAt: new Date(Date.now() - (i + 1) * DAY) }));
    }
    await writeSetting(world.db, 'retention.max_deletes_per_run', 2);
    const first = await runRetention(world.deps(), 'maintenance', plentyOfSpace);
    expect(first).toMatchObject({ deleted: 2, limitReached: true });
    expect(await kinds()).toEqual(['retention_limit']);
    const ready = async () =>
      (await world.db.select().from(programMedia).where(eq(programMedia.status, 'ready'))).length;
    expect(await ready()).toBe(3);

    const second = await runRetention(world.deps(), 'maintenance', plentyOfSpace);
    expect(second.deleted).toBe(2);
    expect(await ready()).toBe(1);
  });
});

describe('実行の安全策', () => {
  it('判定のあとに保存された番組は、消さない（実行の直前にkeepsを読み直す）', async () => {
    const target = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    const other = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    const plan = planRetention({
      media: await loadCandidates(world.db),
      now: new Date(),
      expire: true,
      capacity: null,
      thresholdPercent: 5,
      maxDeletes: 10,
    });
    expect(plan.actions.map((a) => a.mediaId).sort()).toEqual(
      [target.mediaId, other.mediaId].sort(),
    );

    // 判定のあとで、利用者が保存した
    await keep(target.programId);
    for (const action of plan.actions) await deleteConverted(world.deps(), action);

    expect(await exists(target.path)).toBe(true);
    expect((await row(target.mediaId)).status).toBe('ready');
    expect(await exists(other.path)).toBe(false);
  });

  it('保存の処理が行を押さえている間に来た削除は、待ってからkeepsを読み、消さない', async () => {
    const target = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    await saveUser();
    let locked = (): void => undefined;
    const hasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release = (): void => undefined;
    const releasing = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = world.db.transaction(async (tx) => {
      // 保存する側と同じ順序：変換版の行を押さえてからkeepsに入れる
      await tx
        .select({ id: programMedia.id })
        .from(programMedia)
        .where(eq(programMedia.programId, target.programId))
        .for('update');
      locked();
      await releasing;
      await tx.insert(keeps).values({ programId: target.programId });
    });
    await hasLock;
    let settled = false;
    const deleting = deleteConverted(world.deps(), {
      mediaId: target.mediaId,
      reason: 'expired',
    }).finally(() => {
      settled = true;
    });
    // 削除が行のロックを待っているのを見てから、保存の側を終わらせる
    await waitForLockWaiter(world.db, () => settled);
    release();
    const outcome = await deleting;
    await holding;
    expect(outcome).toEqual({ kind: 'skipped', reason: 'kept' });
    expect(await exists(target.path)).toBe(true);
  });

  it('状態がreadyでなくなったもの、期限が延びたものは消さない', async () => {
    const extended = await world.addConverted({ expiresAt: new Date(Date.now() + DAY) });
    expect(
      await deleteConverted(world.deps(), { mediaId: extended.mediaId, reason: 'expired' }),
    ).toEqual({ kind: 'skipped', reason: 'not_expired' });
    const queued = await world.addConverted({ status: 'queued' });
    expect(
      await deleteConverted(world.deps(), { mediaId: queued.mediaId, reason: 'low_space' }),
    ).toEqual({ kind: 'skipped', reason: 'not_ready' });
    expect(await exists(extended.path)).toBe(true);
  });

  it('行の書き換えに失敗したら、ファイルを消さずに残す（行が消えたファイルを指さない）', async () => {
    const target = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    await world.db
      .execute(sql`create function fail_media_update() returns trigger language plpgsql as $$
      begin raise exception 'injected'; end $$`);
    await world.db.execute(
      sql.raw(`create trigger fail_media_update before update on program_media
        for each row when (old.id = ${target.mediaId}) execute function fail_media_update()`),
    );
    try {
      const outcome = await deleteConverted(world.deps(), {
        mediaId: target.mediaId,
        reason: 'expired',
      });
      expect(outcome.kind).toBe('failed');
    } finally {
      await world.db.execute(sql`drop trigger fail_media_update on program_media`);
      await world.db.execute(sql`drop function fail_media_update`);
    }
    expect(await exists(target.path)).toBe(true);
    expect((await row(target.mediaId)).status).toBe('ready');
    // 次の回では消せる
    expect(
      await deleteConverted(world.deps(), { mediaId: target.mediaId, reason: 'expired' }),
    ).toMatchObject({ kind: 'deleted' });
    expect(await exists(target.path)).toBe(false);
  });

  it('保存先の外・置き場の外を指す変換版は消さず、ログと通知を残す', async () => {
    const secret = join(world.outsideRoot, 'secret.ts');
    await writeFile(secret, 'x');
    const outside = await world.addConverted({
      expiresAt: new Date(Date.now() - DAY),
      path: secret,
    });
    // 保存先の下にあるシンボリックリンクが外を指す
    await symlink(world.outsideRoot, join(world.storageDir, 'link'));
    const viaLink = await world.addConverted({
      expiresAt: new Date(Date.now() - DAY),
      path: join(world.storageDir, 'link', 'linked.ts'),
    });

    const summary = await runRetention(world.deps(), 'maintenance', plentyOfSpace);

    expect(summary).toMatchObject({ deleted: 0, rejected: 2 });
    expect(await exists(secret)).toBe(true);
    expect(await exists(join(world.outsideRoot, 'linked.ts'))).toBe(true);
    expect((await row(outside.mediaId)).status).toBe('ready');
    expect((await row(viaLink.mediaId)).status).toBe('ready');
    expect(await kinds()).toEqual(['retention_path_rejected', 'retention_path_rejected']);
    expect(world.logs.some((line) => line.includes('置き場の外などのため'))).toBe(true);
  });

  it('リング・放送画質のファイルには触らない（保存先の種類がarchiveでない、置き場のルートの外）', async () => {
    const ringFile = join(world.ringRoot, 'server1', 'ch_3273801040.ts');
    await writeFile(ringFile, 'ring');
    // 保存先がリングの行を指している
    const onRing = await world.addConverted({
      expiresAt: new Date(Date.now() - DAY),
      storageId: world.ringId,
      path: ringFile,
    });
    // archiveとして登録された保存先が、置き場のルート（MIRUNE_ARCHIVE_ROOT）の外にある
    await mkdir(join(world.ringRoot, 'misregistered'), { recursive: true });
    const [misregistered] = await world.db
      .insert(storages)
      .values({
        name: 'misregistered',
        kind: 'archive',
        path: join(world.ringRoot, 'misregistered'),
      })
      .returning();
    const ringCopy = join(world.ringRoot, 'misregistered', 'x.ts');
    await writeFile(ringCopy, 'ring');
    const misplaced = await world.addConverted({
      expiresAt: new Date(Date.now() - DAY),
      storageId: misregistered?.id ?? 0,
      path: ringCopy,
    });

    const summary = await runRetention(world.deps(), 'maintenance', plentyOfSpace);

    expect(summary).toMatchObject({ deleted: 0, rejected: 2 });
    expect(await exists(ringFile)).toBe(true);
    expect(await exists(ringCopy)).toBe(true);
    expect((await row(onRing.mediaId)).status).toBe('ready');
    expect((await row(misplaced.mediaId)).status).toBe('ready');
  });

  it('放送画質の行（kind = broadcast）は、期限切れの印があっても判定の対象にならない', async () => {
    const converted = await world.addConverted({ expiresAt: new Date(Date.now() + 5 * DAY) });
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId: converted.programId,
        kind: 'broadcast',
        status: 'available',
        mirakcRecorder: 'ch_1',
        mirakcRecordId: 1,
        sizeBytes: 5 * GB,
        expiresAt: new Date(Date.now() - DAY),
        recordedFrom: new Date(Date.now() - 30 * DAY),
      }),
    );
    expect((await loadCandidates(world.db)).map((c) => c.mediaId)).toEqual([converted.mediaId]);
    await runRetention(world.deps(), 'maintenance', lowSpace(1 * GB));
    const [broadcast] = await world.db
      .select()
      .from(programMedia)
      .where(eq(programMedia.kind, 'broadcast'));
    expect(broadcast).toMatchObject({ status: 'available', deletedAt: null });
  });

  it('変換を待っている・変換中の録画のDRに印を付ける（空き容量のための削除で後に回す）', async () => {
    const encoding = await world.addConverted({ status: 'encoding' });
    const ready = await world.addConverted({});
    const dr = async (mediaId: number) => {
      const source = await row(mediaId);
      const [inserted] = await world.db
        .insert(programMedia)
        .values({
          programId: source.programId,
          recordingId: source.recordingId,
          kind: 'broadcast',
          status: 'copied',
          storageId: world.archiveId,
          path: `${mediaId}-broadcast.ts`,
          sizeBytes: 5 * GB,
          recordedFrom: new Date(Date.now() - DAY),
        })
        .returning({ id: programMedia.id });
      if (inserted === undefined) throw new Error('行を作れなかった');
      return inserted.id;
    };
    const sourceOfConversion = await dr(encoding.mediaId);
    const convertedDr = await dr(ready.mediaId);
    const candidates = await loadCandidates(world.db);
    expect(candidates.find((c) => c.mediaId === sourceOfConversion)?.converting).toBe(true);
    expect(candidates.find((c) => c.mediaId === convertedDr)?.converting).toBe(false);
    expect(candidates.find((c) => c.mediaId === ready.mediaId)?.converting).toBe(false);
  });

  it('消せなかった番組があれば、それを除いて、足りない分を別の番組で補う', async () => {
    const secret = join(world.outsideRoot, 'big.ts');
    await writeFile(secret, 'x');
    // いちばん優先して消したい（長時間・古い）番組が、置き場の外を指している
    const blocked = await world.addConverted({
      quality: 'long',
      recordedFrom: new Date(Date.now() - 30 * DAY),
      sizeBytes: 10 * GB,
      path: secret,
    });
    const usable = await world.addConverted({
      quality: 'standard',
      recordedFrom: new Date(Date.now() - 2 * DAY),
      sizeBytes: 10 * GB,
    });
    const summary = await runRetention(world.deps(), 'capacity', lowSpace(1 * GB));
    expect(summary).toMatchObject({ deleted: 1, rejected: 1 });
    expect((await row(blocked.mediaId)).status).toBe('ready');
    expect((await row(usable.mediaId)).status).toBe('deleted');
  });

  it('同時には走らない。排他の鍵を別の処理が持っていれば何もしない', async () => {
    const old = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    const lock = await tryAcquireLock(world.redis, 'other', 60_000, redisKeys.retentionLock);
    expect(lock).not.toBeNull();
    const summary = await runRetention(world.deps(), 'maintenance', plentyOfSpace);
    expect(summary.skippedByLock).toBe(true);
    expect(await exists(old.path)).toBe(true);
    await lock?.release();
    expect((await runRetention(world.deps(), 'maintenance', plentyOfSpace)).deleted).toBe(1);
  });

  it('長い処理のあいだは鍵を延ばし続け、止めれば期限で外れる', async () => {
    const ttl = 300;
    const lock = await tryAcquireLock(world.redis, 'retention', ttl, redisKeys.retentionLock);
    if (lock === null) throw new Error('鍵を取れなかった');
    const stop = keepRenewing(lock, ttl);
    await new Promise((resolve) => setTimeout(resolve, ttl * 3));
    expect(await world.redis.exists(redisKeys.retentionLock)).toBe(1);
    stop();
    await new Promise((resolve) => setTimeout(resolve, ttl * 2));
    expect(await world.redis.exists(redisKeys.retentionLock)).toBe(0);
  });

  it('変換済みの保存先の目印がなければ、この回を飛ばして何も消さない。目印が現れたら消す', async () => {
    await rm(join(world.archiveRoot, '.mirune-storage'), { force: true });
    const old = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    const guard = createStorageMarkerGuard({
      kinds: ['archive'],
      roots: { ring: world.ringRoot, archive: world.archiveRoot, backup: world.base },
      cacheMs: 0,
    });
    const summary = await runRetention(
      world.deps({ storageGuard: guard }),
      'maintenance',
      plentyOfSpace,
    );
    expect(summary.deleted).toBe(0);
    expect(await exists(old.path)).toBe(true);
    expect((await row(old.mediaId)).status).toBe('ready');

    await writeFile(join(world.archiveRoot, '.mirune-storage'), 'mirune_storage=1\n');
    const again = await runRetention(
      world.deps({ storageGuard: guard }),
      'maintenance',
      plentyOfSpace,
    );
    expect(again.deleted).toBe(1);
    expect((await row(old.mediaId)).status).toBe('expired');
    await rm(join(world.archiveRoot, '.mirune-storage'), { force: true });
  });

  it('手での削除も、保存先の目印がなければ消さない（ファイルが見えないのを消した扱いにしない）', async () => {
    await rm(join(world.archiveRoot, '.mirune-storage'), { force: true });
    const target = await world.addConverted({});
    const guard = createStorageMarkerGuard({
      kinds: ['archive'],
      roots: { ring: world.ringRoot, archive: world.archiveRoot, backup: world.base },
      cacheMs: 0,
    });
    const outcome = await deleteConverted(world.deps({ storageGuard: guard }), {
      mediaId: target.mediaId,
      reason: 'manual',
    });
    expect(outcome).toEqual({ kind: 'skipped', reason: 'storage_missing' });
    expect((await row(target.mediaId)).status).toBe('ready');
  });
});

describe('自動保存のルール', () => {
  it('自動保存のルールに当たる番組は、自動削除の前に保存される（取りこぼしの補完）', async () => {
    const target = await world.addConverted({
      name: 'ガイアの夜明け',
      expiresAt: new Date(Date.now() - DAY),
    });
    const plain = await world.addConverted({ expiresAt: new Date(Date.now() - DAY) });
    await world.db.insert(qualityRules).values({
      priority: 1,
      matchKind: 'keyword',
      pattern: 'ガイア',
      autoKeep: true,
      // 番組（3日前の放送）が終わる前から、あるルール
      createdAt: new Date(Date.now() - 10 * DAY),
    });
    // 保存する利用者がまだいなければ保存できない（消すのは止めたいが、判定は期限切れとして動く）
    await saveUser();

    await runRetention(world.deps(), 'maintenance', plentyOfSpace);

    expect(await exists(target.path)).toBe(true);
    expect((await row(target.mediaId)).status).toBe('ready');
    expect(await exists(plain.path)).toBe(false);
    const [saved] = await world.db
      .select()
      .from(keeps)
      .where(eq(keeps.programId, target.programId));
    // 自動で残した番組も、放送画質を残す対象（この番組には放送画質の実体がないので、残せなかった）
    expect(saved).toMatchObject({ keepBroadcast: true, broadcastCopy: 'missed' });
  });

  it('ルールを作った時刻より前に放送が終わった番組は、自動で残さない（過去の番組がまとめて残らない）', async () => {
    const old = await world.addConverted({
      name: 'ガイアの夜明け',
      expiresAt: new Date(Date.now() + DAY),
    });
    const fresh = await world.addConverted({
      name: 'ガイアの夜明け 再放送',
      recordedFrom: new Date(Date.now() - 2 * 3_600_000),
      expiresAt: new Date(Date.now() + DAY),
    });
    await world.db.insert(qualityRules).values({
      priority: 1,
      matchKind: 'keyword',
      pattern: 'ガイア',
      autoKeep: true,
      // 3日前の番組は作る前に終わり、1時間前に終わった番組は作ったあとに終わった
      createdAt: new Date(Date.now() - 2 * DAY),
    });
    await saveUser();

    await runRetention(world.deps(), 'maintenance', plentyOfSpace);

    const saved = await world.db.select().from(keeps);
    expect(saved.map((k) => k.programId)).toEqual([fresh.programId]);
    expect(saved.some((k) => k.programId === old.programId)).toBe(false);
  });

  it('どのルールより前に終わった番組は読み込まず、いちばん古いルールのあとに終わった番組は照合する', async () => {
    const old = await world.addConverted({
      name: 'ガイアの夜明け',
      recordedFrom: new Date(Date.now() - 5 * DAY),
    });
    const middle = await world.addConverted({
      name: 'ガイアの夜明け',
      recordedFrom: new Date(Date.now() - 3 * DAY),
    });
    const fresh = await world.addConverted({
      name: 'カンブリア宮殿',
      recordedFrom: new Date(Date.now() - 2 * 3_600_000),
    });
    await world.db.insert(qualityRules).values([
      {
        priority: 1,
        matchKind: 'keyword',
        pattern: 'ガイア',
        autoKeep: true,
        createdAt: new Date(Date.now() - 4 * DAY),
      },
      {
        priority: 2,
        matchKind: 'keyword',
        pattern: 'カンブリア',
        autoKeep: true,
        createdAt: new Date(Date.now() - DAY),
      },
    ]);
    const rules = await world.db.select().from(qualityRules);

    const candidates = (await autoKeepCandidates(world.db, rules)).map((c) => c.id).sort();
    expect(candidates).toEqual([middle.programId, fresh.programId].sort());
    expect(candidates).not.toContain(old.programId);

    await applyAutoKeeps(world.deps());
    const saved = (await world.db.select().from(keeps)).map((k) => k.programId).sort();
    expect(saved).toEqual([middle.programId, fresh.programId].sort());
  });
});

describe('放送画質が上書きされそうな番組', () => {
  it('上書きまで2時間を切ってもまだ変換できていない番組を、番組ごとに1回だけ通知する', async () => {
    await world.addConverted({
      status: 'queued',
      overwriteAt: new Date(Date.now() + 60 * 60_000),
      name: '間に合わない番組',
    });
    // まだ余裕のある番組と、変換が済んだ番組は通知しない
    await world.addConverted({
      status: 'queued',
      overwriteAt: new Date(Date.now() + 5 * 3_600_000),
    });
    await world.addConverted({ overwriteAt: new Date(Date.now() + 30 * 60_000) });

    await runRetention(world.deps(), 'capacity', plentyOfSpace);
    // 30分後のクールダウンを待たずに、もう一度走らせても同じ番組は通知しない
    await world.redis.flushdb();
    await runRetention(world.deps(), 'capacity', plentyOfSpace);

    const notes = await world.db.select().from(notifications);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ kind: 'overwrite_risk', severity: 'warning' });
    expect(notes[0]?.message).toContain('間に合わない番組');
  });
});

describe('設定の既定値', () => {
  it('seedがretention.enabled（true）と上限（500）を入れる', async () => {
    const rows = await world.db.select().from(settings);
    const byKey = new Map(rows.map((r) => [r.key, r.value]));
    expect(byKey.get('retention.enabled')).toBe(true);
    expect(byKey.get('retention.max_deletes_per_run')).toBe(500);
    expect(byKey.get('storage.free_threshold_percent')).toBe(5);
  });
});

describe('保存先の容量の測り直し', () => {
  it('有効な保存先の容量・使用量・測った時刻を書き直す。測れない保存先と無効の保存先は飛ばす', async () => {
    const now = new Date('2026-11-09T12:00:00+09:00');
    await world.db.insert(storages).values([
      { name: 'archive-gone', kind: 'archive', path: join(world.archiveRoot, 'no-such-dir') },
      {
        name: 'archive-off',
        kind: 'archive',
        path: join(world.archiveRoot, 'off'),
        enabled: false,
      },
    ]);
    await mkdir(join(world.archiveRoot, 'off'), { recursive: true });
    const deps = world.deps({ now: () => now });
    await refreshStorageUsage(deps);
    const byName = async (name: string) => {
      const [found] = await world.db.select().from(storages).where(eq(storages.name, name));
      if (found === undefined) throw new Error('行がない');
      return found;
    };
    const measured = await byName('archive');
    expect(measured.totalBytes).toBeGreaterThan(0);
    expect(measured.measuredAt?.getTime()).toBe(now.getTime());
    expect((await byName('archive-gone')).measuredAt).toBeNull();
    expect((await byName('archive-off')).measuredAt).toBeNull();

    // 次の確認で、測った時刻が新しくなる
    const later = new Date(now.getTime() + 60_000);
    await refreshStorageUsage(world.deps({ now: () => later }));
    expect((await byName('archive')).measuredAt?.getTime()).toBe(later.getTime());
  });

  it('測り方を差し替えられる（差し替えた側が書かないなら、何も書かない）', async () => {
    await world.db.update(storages).set({ measuredAt: null });
    await refreshStorageUsage(world.deps(), {
      measure: () => Promise.resolve({ capacity: null, source: 'unavailable' }),
    });
    const [found] = await world.db.select().from(storages).where(eq(storages.name, 'archive'));
    expect(found?.measuredAt).toBeNull();
  });
});
