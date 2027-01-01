import { access, chmod, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  keeps,
  listDetachedRings,
  notifications,
  programMedia,
  programs,
  storages,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { writeOrphanRing } from '../../testing/orphan-fixture';
import { DAY, type World, startWorld } from '../../testing/world';
import { purgeDetached } from './detached';
import { reconcileAll } from './reconcile';
import { runPurgeDetached, runRetention } from './retention';
import { withRecording } from '@mirune/shared/testing';

/*
 * 全録から外した局の放送画質：
 *  - 外した局の放送画質の行は、orphan/ に移したリングに記録が入っていれば「全録から外した局の放送画質」（再生できる）になる
 *  - 外してから、その局の放送画質の期間が過ぎたら、リングのファイルを削除する（今全録している局のリングには触らない）
 *  - 設定画面・管理コマンドからは、期間を待たずに今すぐ削除できる
 */

let world: World;
const mock = new MockMirakc();
let url: string;
let nhkChannelId: number;
let etvChannelId: number;
let storagePath: string;
let programSeq = 0;

const NHK = 3273601024;
const ETV = 3273601032;
const nowSec = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
  storagePath = join(world.ringRoot, 'server1');
  const [nhk, etv] = await world.db
    .insert(channels)
    .values([
      {
        networkId: 32736,
        serviceId: 1024,
        mirakcServiceId: NHK,
        name: 'NHK総合１',
        type: 'GR',
        channel: '27',
        transportGroup: 'GR27',
        timeshiftEnabled: false,
        ringDays: '2',
        // 変換しない（今すぐの削除は変換を待つため。変換を待つ場合は個別に確かめる）
        keepHoursMask: 0,
      },
      {
        networkId: 32736,
        serviceId: 1032,
        mirakcServiceId: ETV,
        name: 'Eテレ１',
        type: 'GR',
        channel: '26',
        transportGroup: 'GR26',
        timeshiftEnabled: false,
        ringDays: '1',
        // 変換しない（今すぐの削除は変換を待つため。変換を待つ場合は個別に確かめる）
        keepHoursMask: 0,
      },
    ])
    .returning({ id: channels.id });
  if (nhk === undefined || etv === undefined) throw new Error('準備に失敗した');
  nhkChannelId = nhk.id;
  etvChannelId = etv.id;
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  // 前のテストが置いたリングのファイルを片づける
  await chmod(join(storagePath, 'orphan'), 0o755).catch(() => undefined);
  await rm(storagePath, { recursive: true, force: true });
  await mkdir(storagePath, { recursive: true });
  mock.reset();
  // 全録しているのは日テレのみ（NHKとEテレは外した局）
  mock.addRecorder({
    name: 'ch_3273801040',
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: 3273801040,
    recording: true,
  });
});

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );
const media = async (id: number) => {
  const [row] = await world.db.select().from(programMedia).where(eq(programMedia.id, id));
  if (row === undefined) throw new Error('行がない');
  return row;
};
const reconcile = () => reconcileAll(world.deps({ client: createMirakcClient({ baseUrl: url }) }));
/** 変換の行をすべて完了にする（残した番組は時間帯によらず変換するため） */
const finishConversions = () =>
  world.db.update(programMedia).set({ status: 'ready' }).where(eq(programMedia.kind, 'converted'));

async function addBroadcast(
  channelId: number,
  serviceId: number,
  recordId: number,
  status: 'recording' | 'available' | 'copied' = 'available',
) {
  const n = ++programSeq;
  const id = 900_000_000_000 + n;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: n,
      startAt: new Date(Date.UTC(2026, 10, 6, 10, 0)),
      endAt: new Date(Date.UTC(2026, 10, 6, 11, 0)),
      durationMs: 3_600_000,
      name: `番組${n}`,
    });
  const [row] = await world.db
    .insert(programMedia)
    .values(
      await withRecording(world.db, {
        programId: id,
        kind: 'broadcast',
        status,
        mirakcRecorder: `ch_${serviceId}`,
        mirakcRecordId: recordId,
        recordedFrom: new Date(Date.UTC(2026, 10, 6, 10, 0)),
        recordedTo: new Date(Date.UTC(2026, 10, 6, 11, 0)),
        durationMs: 3_600_000,
        sizeBytes: 188 * 1000,
      }),
    )
    .returning({ id: programMedia.id });
  if (row === undefined) throw new Error('実体を作れなかった');
  return { mediaId: row.id, programId: id };
}

describe('外した局の放送画質を、全録から外した局の放送画質にする', () => {
  it('orphan/ のリングに記録が入っていればdetached（リングとdata-fileの場所、外した時刻、削除する時期）。入っていなければ上書き済み', async () => {
    const stamp = nowSec() - 3600;
    const ring = await writeOrphanRing(storagePath, NHK, stamp, [1_790_000_001, 1_790_000_002]);
    const inRing = await addBroadcast(nhkChannelId, NHK, 1_790_000_001);
    const alsoInRing = await addBroadcast(nhkChannelId, NHK, 1_790_000_002, 'recording');
    const notInRing = await addBroadcast(nhkChannelId, NHK, 1_790_000_099);
    const copied = await addBroadcast(nhkChannelId, NHK, 1_790_000_003, 'copied');

    await reconcile();

    const a = await media(inRing.mediaId);
    expect(a).toMatchObject({
      status: 'detached',
      path: ring.tsFile,
      dataPath: ring.dataFile,
      storageId: world.ringId,
    });
    expect(a.detachedAt?.getTime()).toBe(stamp * 1000);
    // 削除する時期 = 外した時刻 + その局の放送画質の期間（2日）
    expect(a.expiresAt?.getTime()).toBe(stamp * 1000 + 2 * DAY);
    const b = await media(alsoInRing.mediaId);
    expect(b).toMatchObject({ status: 'detached', isPartial: true });
    expect(a.isPartial).toBe(false);
    expect((await media(notInRing.mediaId)).status).toBe('overwritten');
    expect((await media(copied.mediaId)).status).toBe('copied');
    // ファイルには触っていない
    for (const file of ring.files) expect(await exists(file)).toBe(true);
  });

  it('新しい回（外した時刻が新しい組）を先に当てる。同じ局を外して戻してまた外した場合', async () => {
    const older = await writeOrphanRing(storagePath, NHK, nowSec() - 7200, [1_790_000_010]);
    const newer = await writeOrphanRing(storagePath, NHK, nowSec() - 3600, [1_790_000_010]);
    const row = await addBroadcast(nhkChannelId, NHK, 1_790_000_010);
    await reconcile();
    const after = await media(row.mediaId);
    expect(after.path).toBe(newer.tsFile);
    expect(after.path).not.toBe(older.tsFile);
  });

  it('リングを見られない（orphan/ がない）ときは、これまでどおり上書き済み', async () => {
    const row = await addBroadcast(nhkChannelId, NHK, 1_790_000_020);
    await reconcile();
    expect((await media(row.mediaId)).status).toBe('overwritten');
  });

  it('リングのルートの外にある置き場のorphan/ は読まない', async () => {
    const elsewhere = join(world.outsideRoot, 'ring2');
    await writeOrphanRing(elsewhere, NHK, nowSec() - 3600, [1_790_000_030]);
    await world.db.update(storages).set({ path: elsewhere }).where(eq(storages.id, world.ringId));
    const row = await addBroadcast(nhkChannelId, NHK, 1_790_000_030);
    await reconcile();
    expect((await media(row.mediaId)).status).toBe('overwritten');
    await world.db.update(storages).set({ path: storagePath }).where(eq(storages.id, world.ringId));
  });

  it('再生できる放送画質が残っている外した局の一覧（局、番組の数、大きさ、削除する時期）', async () => {
    const stamp = nowSec() - 3600;
    await writeOrphanRing(storagePath, NHK, stamp, [1_790_000_040, 1_790_000_041]);
    await addBroadcast(nhkChannelId, NHK, 1_790_000_040);
    await addBroadcast(nhkChannelId, NHK, 1_790_000_041);
    await reconcile();
    const rings = await listDetachedRings(world.db);
    expect(rings).toHaveLength(1);
    expect(rings[0]).toMatchObject({
      channelId: nhkChannelId,
      serviceId: NHK,
      programs: 2,
      bytes: 2 * 188_000,
    });
    expect(rings[0]?.expiresAt?.getTime()).toBe(stamp * 1000 + 2 * DAY);
  });
});

describe('期間が過ぎたら削除する', () => {
  it('局ごとの放送画質の期間（NHK 2日、Eテレ1日）を過ぎた組だけを削除し、行を上書き済みにする。有効なリングと期間内の組は残す', async () => {
    // NHK：3日前に外した（期限切れ）と、1日前に外した（まだ）。Eテレ：1.5日前に外した（期限切れ）
    const nhkOld = await writeOrphanRing(storagePath, NHK, nowSec() - 3 * 86400, [1_790_000_050]);
    const nhkNew = await writeOrphanRing(storagePath, NHK, nowSec() - 86400, [1_790_000_051]);
    const etvOld = await writeOrphanRing(storagePath, ETV, nowSec() - 129_600, [1_790_000_052]);
    // 今全録している局のリング（日テレ）。orphan/ の外
    const activeTs = join(storagePath, '3273801040.ts');
    const activeData = join(storagePath, '3273801040.json');
    await writeFile(activeTs, 'recording now');
    await writeFile(activeData, '{}');

    const a = await addBroadcast(nhkChannelId, NHK, 1_790_000_050);
    const b = await addBroadcast(nhkChannelId, NHK, 1_790_000_051);
    const c = await addBroadcast(etvChannelId, ETV, 1_790_000_052);
    await reconcile();
    expect((await media(a.mediaId)).status).toBe('detached');

    const summary = await runRetention(world.deps(), 'maintenance');
    expect(summary.skippedByLock).toBe(false);

    for (const file of nhkOld.files) expect(await exists(file)).toBe(false);
    for (const file of etvOld.files) expect(await exists(file)).toBe(false);
    for (const file of nhkNew.files) expect(await exists(file)).toBe(true);
    expect(await exists(activeTs)).toBe(true);
    expect(await exists(activeData)).toBe(true);
    expect((await media(a.mediaId)).status).toBe('overwritten');
    expect((await media(c.mediaId)).status).toBe('overwritten');
    expect((await media(b.mediaId)).status).toBe('detached');
  });

  it('空き容量の確認（capacity）でも、期間を過ぎた組は削除する', async () => {
    const old = await writeOrphanRing(storagePath, NHK, nowSec() - 3 * 86400, [1_790_000_060]);
    await addBroadcast(nhkChannelId, NHK, 1_790_000_060);
    await reconcile();
    await runRetention(world.deps(), 'capacity');
    for (const file of old.files) expect(await exists(file)).toBe(false);
  });

  it('自動削除を止めている間（retention.enabled = false）は、期間を過ぎても削除しない', async () => {
    await writeSettingDisabled();
    const old = await writeOrphanRing(storagePath, NHK, nowSec() - 3 * 86400, [1_790_000_070]);
    const row = await addBroadcast(nhkChannelId, NHK, 1_790_000_070);
    await reconcile();
    await runRetention(world.deps(), 'maintenance');
    for (const file of old.files) expect(await exists(file)).toBe(true);
    expect((await media(row.mediaId)).status).toBe('detached');
  });

  it('ファイルがなくなっているのに全録から外した局のままの行（手で削除された）は、上書き済みにする', async () => {
    const ring = await writeOrphanRing(storagePath, NHK, nowSec() - 3600, [1_790_000_080]);
    const row = await addBroadcast(nhkChannelId, NHK, 1_790_000_080);
    await reconcile();
    expect((await media(row.mediaId)).status).toBe('detached');
    for (const file of ring.files) await rm(file);
    const summary = await purgeDetached(world.deps(), { force: false, serviceId: null });
    expect(summary.rows).toBe(1);
    expect((await media(row.mediaId)).status).toBe('overwritten');
  });

  it('orphan/ にあっても、時刻の印のないファイル（有効なリングと同じ名前など）は、削除の対象にしない', async () => {
    const dir = join(storagePath, 'orphan');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'README'), 'x');
    await writeFile(join(dir, `${NHK}.ts`), 'looks like an active ring name');
    await runRetention(world.deps(), 'maintenance');
    expect((await readdir(dir)).sort()).toEqual([`${NHK}.ts`, 'README'].sort());
  });

  it.skipIf(process.getuid?.() === 0)(
    'orphan/ に書き込む権限がなければ、行とファイルはそのままで、通知する（番組ごとでなく組ごとに1回）',
    async () => {
      const old = await writeOrphanRing(storagePath, NHK, nowSec() - 3 * 86400, [1_790_000_090]);
      const row = await addBroadcast(nhkChannelId, NHK, 1_790_000_090);
      await reconcile();
      await chmod(old.dir, 0o555);
      try {
        const summary = await purgeDetached(world.deps(), { force: false, serviceId: null });
        expect(summary.permission).toBe(1);
        await purgeDetached(world.deps(), { force: false, serviceId: null });
      } finally {
        await chmod(old.dir, 0o755);
      }
      for (const file of old.files) expect(await exists(file)).toBe(true);
      expect((await media(row.mediaId)).status).toBe('detached');
      const kinds = (await world.db.select().from(notifications)).map((n) => n.kind);
      expect(kinds).toEqual(['detached_purge_failed']);
    },
  );
});

describe('設定画面・管理コマンドから今すぐ削除する', () => {
  it('期間内でも、指定した局の組だけを削除する。ほかの局と有効なリングは残す', async () => {
    const nhk = await writeOrphanRing(storagePath, NHK, nowSec() - 3600, [1_790_000_100]);
    const etv = await writeOrphanRing(storagePath, ETV, nowSec() - 3600, [1_790_000_101]);
    const a = await addBroadcast(nhkChannelId, NHK, 1_790_000_100);
    const b = await addBroadcast(etvChannelId, ETV, 1_790_000_101);
    await reconcile();

    const summary = await runPurgeDetached(world.deps(), NHK);
    expect(summary).toMatchObject({ purged: 1, files: 4 });
    for (const file of nhk.files) expect(await exists(file)).toBe(false);
    for (const file of etv.files) expect(await exists(file)).toBe(true);
    expect((await media(a.mediaId)).status).toBe('overwritten');
    expect((await media(b.mediaId)).status).toBe('detached');

    await runPurgeDetached(world.deps(), null);
    for (const file of etv.files) expect(await exists(file)).toBe(false);
    expect((await media(b.mediaId)).status).toBe('overwritten');
  });

  it('自動削除を止めていても、頼まれた削除は行う', async () => {
    await writeSettingDisabled();
    const ring = await writeOrphanRing(storagePath, NHK, nowSec() - 3600, [1_790_000_110]);
    await addBroadcast(nhkChannelId, NHK, 1_790_000_110);
    await reconcile();
    await runPurgeDetached(world.deps(), null);
    for (const file of ring.files) expect(await exists(file)).toBe(false);
  });
});

describe('残した番組の放送画質（コピー前に外した局のリングが消える）', () => {
  it('コピー待ちのまま外した局のリングが削除されると、残せなかった（missed）になり、通知する', async () => {
    const [user] = await world.db
      .insert(users)
      .values({ login: 'keeper@example.com', displayName: '残す人' })
      .returning();
    if (user === undefined) throw new Error('準備に失敗した');
    const ring = await writeOrphanRing(storagePath, NHK, nowSec() - 3 * 86400, [1_790_000_120]);
    const row = await addBroadcast(nhkChannelId, NHK, 1_790_000_120);
    await world.db.insert(keeps).values({
      programId: row.programId,
      keepBroadcast: true,
      broadcastCopy: 'pending',
    });
    await reconcile();
    // 外した局のリングに残っている間は、コピー待ちのまま
    expect(
      (await world.db.select().from(keeps).where(eq(keeps.programId, row.programId)))[0]
        ?.broadcastCopy,
    ).toBe('pending');
    await finishConversions();
    // 頼まれた削除でも、コピーを待っている間はリングを削除しない
    expect(await purgeDetached(world.deps(), { force: true, serviceId: null })).toMatchObject({
      purged: 0,
      waiting: 1,
    });
    for (const file of ring.files) expect(await exists(file)).toBe(true);
    // リングが別の理由（手での削除など）でなくなると、残せなかった（missed）になる
    for (const file of ring.files) await rm(file, { force: true });
    await purgeDetached(world.deps(), { force: true, serviceId: null });
    expect(
      (await world.db.select().from(keeps).where(eq(keeps.programId, row.programId)))[0]
        ?.broadcastCopy,
    ).toBe('missed');
    expect((await world.db.select().from(notifications)).map((n) => n.kind)).toContain(
      'keep_copy_missed',
    );
  });
});

describe('残すためのコピーが済んでいない外した局のリング', () => {
  it('期間を過ぎても、残した番組のコピー・DRのコピーが待ち・実行中なら削除せず、済んだら削除する', async () => {
    const [user] = await world.db
      .insert(users)
      .values({ login: 'keeper@example.com', displayName: '残す人' })
      .returning();
    if (user === undefined) throw new Error('準備に失敗した');
    const kept = await writeOrphanRing(storagePath, NHK, nowSec() - 3 * 86400, [1_790_000_130]);
    const stored = await writeOrphanRing(storagePath, ETV, nowSec() - 2 * 86400, [1_790_000_131]);
    const keptRow = await addBroadcast(nhkChannelId, NHK, 1_790_000_130);
    const storedRow = await addBroadcast(etvChannelId, ETV, 1_790_000_131);
    await world.db.insert(keeps).values({
      programId: keptRow.programId,
      keepBroadcast: true,
      broadcastCopy: 'pending',
    });
    await reconcile();
    await world.db
      .update(programMedia)
      .set({ storeCopy: 'copying' })
      .where(eq(programMedia.id, storedRow.mediaId));

    const waiting = await purgeDetached(world.deps(), { force: false, serviceId: null });
    expect(waiting).toMatchObject({ purged: 0, waiting: 2 });
    for (const file of [...kept.files, ...stored.files]) expect(await exists(file)).toBe(true);
    expect((await media(keptRow.mediaId)).status).toBe('detached');

    await world.db
      .update(keeps)
      .set({ broadcastCopy: 'failed' })
      .where(eq(keeps.programId, keptRow.programId));
    await world.db
      .update(programMedia)
      .set({ storeCopy: 'failed' })
      .where(eq(programMedia.id, storedRow.mediaId));
    expect(await purgeDetached(world.deps(), { force: false, serviceId: null })).toMatchObject({
      purged: 2,
    });
    for (const file of [...kept.files, ...stored.files]) expect(await exists(file)).toBe(false);
  });
});

describe('変換・残す処理を待っている番組がある外した局のリング', () => {
  it('今すぐの削除は、変換待ち・変換を最後まで失敗して代わりに残す前は行わず、変換が完了したら行う', async () => {
    const ring = await writeOrphanRing(storagePath, NHK, nowSec() - 3 * 86400, [1_790_000_140]);
    const row = await addBroadcast(nhkChannelId, NHK, 1_790_000_140);
    await reconcile();
    const dr = await media(row.mediaId);
    const [converted] = await world.db
      .insert(programMedia)
      .values({
        programId: row.programId,
        recordingId: dr.recordingId,
        kind: 'converted',
        status: 'queued',
      })
      .returning({ id: programMedia.id });
    if (converted === undefined) throw new Error('準備に失敗した');

    expect((await listDetachedRings(world.db))[0]?.waiting).toEqual({ convert: 1, copy: 0 });
    expect(await runPurgeDetached(world.deps(), NHK)).toMatchObject({ purged: 0, waiting: 1 });
    for (const file of ring.files) expect(await exists(file)).toBe(true);
    expect((await media(row.mediaId)).status).toBe('detached');

    // 最後まで失敗した変換は、DRを代わりに残す印が付くまで待つ
    const setConverted = (status: 'failed' | 'ready') =>
      world.db.update(programMedia).set({ status }).where(eq(programMedia.id, converted.id));
    await setConverted('failed');
    expect((await listDetachedRings(world.db))[0]?.waiting).toEqual({ convert: 0, copy: 1 });
    expect(await runPurgeDetached(world.deps(), NHK)).toMatchObject({ purged: 0, waiting: 1 });
    // 期間で消すときも、代わりに残すコピーは待つ
    expect(await purgeDetached(world.deps(), { force: false, serviceId: null })).toMatchObject({
      purged: 0,
      waiting: 1,
    });

    await setConverted('ready');
    expect((await listDetachedRings(world.db))[0]?.waiting).toEqual({ convert: 0, copy: 0 });
    expect(await runPurgeDetached(world.deps(), NHK)).toMatchObject({ purged: 1 });
    for (const file of ring.files) expect(await exists(file)).toBe(false);
    expect((await media(row.mediaId)).status).toBe('overwritten');
  });

  it('期間で消すときは、変換の待ちを待たない（期限は変換の有無で変えない）', async () => {
    const ring = await writeOrphanRing(storagePath, NHK, nowSec() - 3 * 86400, [1_790_000_150]);
    const row = await addBroadcast(nhkChannelId, NHK, 1_790_000_150);
    await reconcile();
    await world.db.insert(programMedia).values({
      programId: row.programId,
      recordingId: (await media(row.mediaId)).recordingId,
      kind: 'converted',
      status: 'queued',
    });
    expect(await purgeDetached(world.deps(), { force: false, serviceId: null })).toMatchObject({
      purged: 1,
    });
    for (const file of ring.files) expect(await exists(file)).toBe(false);
  });
});

async function writeSettingDisabled() {
  await writeSetting(world.db, 'retention.enabled', false);
}
