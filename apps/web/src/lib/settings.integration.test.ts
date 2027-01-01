import { fileURLToPath } from 'node:url';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  configRevisions,
  createDb,
  lockTunerSettings,
  notifications,
  programMedia,
  programs,
  readSetting,
  runMigrations,
  seed,
  settings,
  storages,
  tunerHosts,
  tuners,
  workers,
  writeSetting,
} from '@mirune/shared/db';
import { parseTimeshiftLayout } from '@mirune/shared/mirakc-plan';
import { getMySettings } from './users';
import { planTunersOf } from './settings-plan';
import {
  checkRecordingSave,
  loadRecordingSettings,
  saveKeepHours,
  saveRecordingSettings,
} from './settings-recording';
import { loadEncodingSettings, saveWorkerSettings } from './settings-encoding';
import { createTestNotification, loadNotifySettings, saveNotifySettings } from './settings-notify';
import { loadKeepDataBroadcast, saveKeepDataBroadcast } from './settings-data-broadcast';
import { loadRetentionSettings, saveRetentionSettings } from './settings-retention';
import { loadRecordingStatus } from './status';
import {
  type TestService,
  startTestPostgres,
  waitForLockWaiter,
  withRecording,
  ensureTestViewer,
} from '@mirune/shared/testing';

/*
 * 設定画面の保存を本物のPostgres（testcontainers）で確かめる：台数が足りない構成は保存されない、
 * 保存すると版（config_revisions）ができて反映の依頼が積まれる、あとの保存が前のpendingを置き換える、など。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let adminId: number;
let ringId: number;
let tunerA: number;
let tunerB: number;
let ch: { nhk: number; ntv: number; ex: number };

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 8 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  const admin = await ensureTestViewer(db);
  adminId = admin.id;
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await db.execute(
    sql`truncate table config_revisions, channel_health, notifications, program_media, programs, channels, tuners, tuner_hosts, storages, workers restart identity cascade`,
  );
  await db.delete(settings);
  await seed(db);
  // 既定はチューナーごとの全録（新しく入れる環境）。ここでは1つのmirakcの全録を確かめる（チューナーごとの全録は下の試験）
  await writeSetting(db, 'mirakc.timeshift_layout', 'single');
  // 用途の決め方は手動（この下の試験は、画面から来た用途をそのまま保存する）。自動は別の試験
  await writeSetting(db, 'tuners.role_mode', 'manual');
  const [ring] = await db
    .insert(storages)
    .values({ name: 'ring', kind: 'ring', path: '/srv/mirune/ring/hdd0', totalBytes: 3e12 })
    .returning();
  await db
    .insert(storages)
    .values({ name: 'archive', kind: 'archive', path: '/srv/mirune/archive/a', totalBytes: 1e12 });
  const [host] = await db
    .insert(tunerHosts)
    .values({ name: 'server1', kind: 'local', baseUrl: null })
    .returning();
  if (ring === undefined || host === undefined) throw new Error('準備に失敗した');
  ringId = ring.id;
  const [t1, t2] = await db
    .insert(tuners)
    .values([
      {
        hostId: host.id,
        name: 'pt3-t1',
        band: 'gr',
        role: 'timeshift',
        command: 'recdvb 1',
        sortOrder: 1,
      },
      {
        hostId: host.id,
        name: 'pt3-t3',
        band: 'gr',
        role: 'reserve',
        command: 'recdvb 3',
        sortOrder: 2,
      },
    ])
    .returning();
  if (t1 === undefined || t2 === undefined) throw new Error('準備に失敗した');
  tunerA = t1.id;
  tunerB = t2.id;
  const rows = await db
    .insert(channels)
    .values([
      {
        networkId: 32736,
        serviceId: 1024,
        mirakcServiceId: 3273601024,
        name: 'NHK総合１',
        type: 'GR',
        channel: '27',
        transportGroup: 'GR27',
        remoteControlKeyId: 1,
        sortOrder: 1,
        timeshiftEnabled: false,
        ringStorageId: ring.id,
      },
      {
        networkId: 32738,
        serviceId: 1040,
        mirakcServiceId: 3273801040,
        name: '日テレ１',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
        remoteControlKeyId: 4,
        sortOrder: 2,
        timeshiftEnabled: true,
        ringStorageId: ring.id,
      },
      {
        networkId: 32738,
        serviceId: 1041,
        mirakcServiceId: 3273801041,
        name: '日テレ２',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
        remoteControlKeyId: 4,
        sortOrder: 2,
        timeshiftEnabled: false,
        ringStorageId: ring.id,
      },
      {
        networkId: 32742,
        serviceId: 1064,
        mirakcServiceId: 3274201064,
        name: 'テレビ朝日',
        type: 'GR',
        channel: '24',
        transportGroup: 'GR24',
        remoteControlKeyId: 5,
        sortOrder: 3,
        timeshiftEnabled: false,
        ringStorageId: ring.id,
      },
    ])
    .returning({ id: channels.id, name: channels.name });
  const idOf = (name: string) => rows.find((r) => r.name === name)?.id ?? 0;
  ch = { nhk: idOf('NHK総合１'), ntv: idOf('日テレ１'), ex: idOf('テレビ朝日') };
});

interface Enqueued {
  revisionId: number;
  scheduledAt: Date;
}

function recorder() {
  const enqueued: Enqueued[] = [];
  const cancelled: number[] = [];
  return {
    enqueued,
    cancelled,
    deps: {
      enqueue: (revisionId: number, scheduledAt: Date) => {
        enqueued.push({ revisionId, scheduledAt });
        return Promise.resolve();
      },
      cancel: (ids: readonly number[]) => {
        cancelled.push(...ids);
        return Promise.resolve();
      },
    },
  };
}

const channelEdit = (
  id: number,
  patch: Partial<{
    timeshiftEnabled: boolean;
    ringDays: number;
    quality: 'high' | 'standard' | 'long';
    retentionDays: number;
    ringStorageId: number | null;
  }> = {},
) => ({
  id,
  timeshiftEnabled: false,
  ringDays: 2,
  quality: 'standard' as const,
  retentionDays: 14,
  ringStorageId: ringId,
  ...patch,
});

describe('チューナーの用途の自動（docs/design/settings-rethink.md §6）', () => {
  const roleOf = async (id: number) =>
    (await db.select().from(tuners).where(eq(tuners.id, id)))[0]?.role;

  it('自動のときは画面から来た用途を使わず、サーバーが決める（局を足すと、足りない分を全録用に上げる）', async () => {
    await writeSetting(db, 'tuners.role_mode', 'auto');
    // 予約・視聴もMiruneで行う構成（既定）：台数2−1台残す＝全録は1つの電波まで
    const rec = recorder();
    const ok = await saveRecordingSettings(
      db,
      adminId,
      {
        // 画面が「予約・視聴用」と送ってきても、サーバーが決め直す
        tuners: [
          { id: tunerA, role: 'reserve' },
          { id: tunerB, role: 'reserve' },
        ],
        channels: [
          channelEdit(ch.nhk),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(ok.ok).toBe(true);
    expect(await roleOf(tunerA)).toBe('timeshift');
    expect(await roleOf(tunerB)).toBe('reserve');
  });

  it('予約・視聴もMiruneで行う構成は、チューナーを1台残す。全録する局が多すぎると保存しない', async () => {
    await writeSetting(db, 'tuners.role_mode', 'auto');
    const rec = recorder();
    const edits = [
      channelEdit(ch.nhk, { timeshiftEnabled: true }),
      channelEdit(ch.ntv, { timeshiftEnabled: true }),
      channelEdit(ch.ex),
    ];
    const check = await checkRecordingSave(db, {
      tuners: [],
      channels: edits,
      applyMode: 'now',
    });
    expect(check.ok).toBe(false);
    const result = await saveRecordingSettings(
      db,
      adminId,
      { tuners: [], channels: edits, applyMode: 'now' },
      rec.deps,
    );
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.issues.join()).toContain(
      '予約録画と視聴に使うチューナーが足りない',
    );
    expect(rec.enqueued).toHaveLength(0);
    // 何も保存しない
    expect(await roleOf(tunerB)).toBe('reserve');
  });

  it('予約・視聴をMiruneで行わない構成は、残さず全録用のまま空ける', async () => {
    await writeSetting(db, 'tuners.role_mode', 'auto');
    await writeSetting(db, 'deployment.manage_mirakc_b', false);
    const rec = recorder();
    const result = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [],
        channels: [
          channelEdit(ch.nhk, { timeshiftEnabled: true }),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(result.ok).toBe(true);
    expect(await roleOf(tunerA)).toBe('timeshift');
    expect(await roleOf(tunerB)).toBe('timeshift');
    const settings = await loadRecordingSettings(db);
    expect(settings.roleMode).toBe('auto');
  });

  it('手動から自動へ切り替える保存は、使っていない全録用を予約・視聴用に直し、決め方を保存する', async () => {
    const rec = recorder();
    // 手動で両方を全録用にしてある（局は1つだけ）
    await db.update(tuners).set({ role: 'timeshift' });
    const result = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [],
        roleMode: 'auto',
        channels: [
          channelEdit(ch.nhk),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(result.ok).toBe(true);
    expect(await readSetting(db, 'tuners.role_mode')).toBe('auto');
    expect(await roleOf(tunerA)).toBe('timeshift');
    expect(await roleOf(tunerB)).toBe('reserve');
  });

  it('自動で局を減らしても、保存のときは全録用を下げない（空きは次のメンテナンス時刻に戻す）', async () => {
    await writeSetting(db, 'tuners.role_mode', 'auto');
    const [host] = await db.select().from(tunerHosts);
    if (host === undefined) throw new Error('準備に失敗した');
    await db.insert(tuners).values({
      hostId: host.id,
      name: 'pt3-t5',
      band: 'gr',
      role: 'timeshift',
      command: 'recdvb 5',
      sortOrder: 5,
    });
    await db.update(tuners).set({ role: 'timeshift' });
    const rec = recorder();
    const result = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [],
        channels: [
          channelEdit(ch.nhk),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(result.ok).toBe(true);
    // 全録に使う1台と、使っていない全録用の1台は、そのまま。全録している地デジの予約・視聴用を1台残すので、最後の1台のみ予約・視聴用
    expect(await roleOf(tunerA)).toBe('timeshift');
    expect(await roleOf(tunerB)).toBe('timeshift');
    const all = await db.select().from(tuners);
    expect(all.filter((t) => t.role === 'reserve')).toHaveLength(1);
  });

  it('予約・視聴用を全部全録用にする保存は断らず、Bは空の設定になり、警告にチューナーで録画する予約の数が入る', async () => {
    await writeSetting(db, 'deployment.manage_mirakc_b', true);
    const edits = {
      tuners: [{ id: tunerB, role: 'timeshift' as const }],
      channels: [
        channelEdit(ch.nhk),
        channelEdit(ch.ntv, { timeshiftEnabled: true }),
        channelEdit(ch.ex),
      ],
      applyMode: 'now' as const,
    };
    const checked = await checkRecordingSave(db, edits);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.warnings.filter((w) => w.kind === 'no_reserve_tuner')).toEqual([
      { kind: 'no_reserve_tuner', guide: true, reservations: 0 },
    ]);
    const rec = recorder();
    const result = await saveRecordingSettings(db, adminId, edits, rec.deps);
    expect(result.ok).toBe(true);
    expect(await roleOf(tunerB)).toBe('timeshift');
    const [b] = await db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.target, 'mirakc_b'));
    expect(b?.yaml).toContain('tuners: []');
  });

  it('「使わない」のチューナーには触れない', async () => {
    await writeSetting(db, 'tuners.role_mode', 'auto');
    await writeSetting(db, 'deployment.manage_mirakc_b', false);
    await db.update(tuners).set({ role: 'unused' }).where(eq(tuners.id, tunerB));
    const rec = recorder();
    const result = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [{ id: tunerB, role: 'timeshift' }],
        channels: [
          channelEdit(ch.nhk),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(result.ok).toBe(true);
    expect(await roleOf(tunerB)).toBe('unused');
  });
});

describe('マシンの変更を用途と一緒に保存する（docs/design/settings-rethink.md §11.4）', () => {
  it('ネットワーク越しのマシンの「ほかの録画に譲る」と「復号する場所」を保存する。このマシンには指定できない', async () => {
    const [remote] = await db
      .insert(tunerHosts)
      .values({ name: 'remote', kind: 'mirakurun', baseUrl: 'http://192.0.2.10:40772' })
      .returning();
    if (remote === undefined) throw new Error('準備に失敗した');
    const [local] = await db.select().from(tunerHosts).where(eq(tunerHosts.kind, 'local'));
    if (local === undefined) throw new Error('準備に失敗した');
    const channelsNow = [
      channelEdit(ch.nhk),
      channelEdit(ch.ntv, { timeshiftEnabled: true }),
      channelEdit(ch.ex),
    ];
    const tunersNow = [
      { id: tunerA, role: 'timeshift' as const },
      { id: tunerB, role: 'reserve' as const },
    ];

    const rejected = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: tunersNow,
        channels: channelsNow,
        applyMode: 'now',
        hosts: [{ id: local.id, yieldToOthers: true }],
      },
      recorder().deps,
    );
    expect(rejected).toMatchObject({ ok: false });

    const ok = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: tunersNow,
        channels: channelsNow,
        applyMode: 'now',
        hosts: [{ id: remote.id, yieldToOthers: true, decodeSetting: 'server' }],
      },
      recorder().deps,
    );
    expect(ok.ok).toBe(true);
    const [row] = await db.select().from(tunerHosts).where(eq(tunerHosts.id, remote.id));
    expect(row).toMatchObject({ yieldToOthers: true, decodeSetting: 'server' });
  });
});

describe('全録から外す前の確認：まだ変換していない番組の数', () => {
  let seq = 0;
  async function addBroadcast(options: {
    status?: 'recording' | 'available' | 'copied' | 'overwritten';
    converted?: 'ready' | 'queued' | 'failed';
    skip?: 'too_short';
  }) {
    seq += 1;
    const id = 800_000_000_000 + seq;
    await db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id,
        mirakcProgramId: id,
        channelId: ch.ntv,
        eventId: seq,
        startAt: new Date(Date.UTC(2026, 10, 6, 10, 0)),
        endAt: new Date(Date.UTC(2026, 10, 6, 11, 0)),
        durationMs: 3_600_000,
        name: `番組${seq}`,
      });
    const keys = { mirakcRecorder: 'ch_3273801040', mirakcRecordId: 1_790_200_000 + seq };
    await db.insert(programMedia).values(
      await withRecording(db, {
        programId: id,
        kind: 'broadcast',
        status: options.status ?? 'available',
        convertSkipReason: options.skip ?? null,
        ...keys,
      }),
    );
    if (options.converted !== undefined) {
      await db.insert(programMedia).values(
        await withRecording(db, {
          programId: id,
          kind: 'converted',
          status: options.converted,
          ...keys,
        }),
      );
    }
    // 同じ記録の行を同じ録画に結ぶ（録画の番号は、書く側が付ける）
  }

  it('外す局の、変換の対象で変換が済んでいない録画（録画中・残っている）を数え、確認の文に出す。済んだもの・対象外・上書き済みは数えない', async () => {
    await addBroadcast({});
    await addBroadcast({ status: 'recording' });
    await addBroadcast({ converted: 'queued' });
    await addBroadcast({ converted: 'failed' });
    await addBroadcast({ converted: 'ready' });
    await addBroadcast({ skip: 'too_short' });
    await addBroadcast({ status: 'overwritten' });

    const checked = await checkRecordingSave(db, {
      tuners: [
        { id: tunerA, role: 'timeshift' },
        { id: tunerB, role: 'reserve' },
      ],
      channels: [
        channelEdit(ch.nhk, { timeshiftEnabled: true }),
        channelEdit(ch.ntv, { timeshiftEnabled: false }),
        channelEdit(ch.ex),
      ],
      applyMode: 'maintenance',
    });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.warnings).toEqual([
      { kind: 'detached', channelId: ch.ntv, channelName: '日テレ１', unconverted: 4 },
    ]);
    // 画面の見積もりが使う数も同じ
    expect((await loadRecordingSettings(db)).warningCounts.unconverted[ch.ntv]).toBe(4);
  });
});

describe('全録の設定設定の保存', () => {
  it('読み出しは画面が要る形（チューナー、局、保存先、台数の判定）になる', async () => {
    const loaded = await loadRecordingSettings(db);
    expect(loaded.tuners.map((t) => [t.name, t.role])).toEqual([
      ['pt3-t1', 'timeshift'],
      ['pt3-t3', 'reserve'],
    ]);
    expect(loaded.channels.find((c) => c.name === '日テレ１')?.number).toBe('041');
    expect(loaded.channels.find((c) => c.name === '日テレ２')?.isSub).toBe(true);
    // 変換した番組がまだないので実測はなし（既定値を使う）
    expect(loaded.channels.every((c) => c.measuredConverted === null)).toBe(true);
    expect(loaded.storages.map((s) => s.kind)).toEqual(['ring', 'archive']);
    const plan = planTunersOf(loaded);
    expect(plan.ok).toBe(true);
    expect(plan.needed).toEqual({ gr: 1, bsCs: 0 });
  });

  it('保存は、ほかの保存や午前4時の戻す処理が終わるまで待ってから読む（鍵で1つずつ通す）', async () => {
    let release = (): void => undefined;
    let locked = (): void => undefined;
    const hasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const held = db.transaction(async (tx) => {
      await lockTunerSettings(tx);
      locked();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await hasLock;
    let finished = false;
    const saving = saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [],
        channels: [channelEdit(ch.nhk, { timeshiftEnabled: true }), channelEdit(ch.ntv)],
        applyMode: 'now',
      },
      recorder().deps,
    ).then((result) => {
      finished = true;
      return result;
    });
    // 鍵を待つ接続が現れたなら、保存はまだ終わっていない
    await waitForLockWaiter(db, () => finished);
    expect(finished).toBe(false);
    release();
    await held;
    expect((await saving).ok).toBe(true);
    expect(finished).toBe(true);
  });

  it('全録用のチューナーが足りない構成は1行も保存しない', async () => {
    const rec = recorder();
    const result = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [
          { id: tunerA, role: 'timeshift' },
          { id: tunerB, role: 'reserve' },
        ],
        channels: [
          channelEdit(ch.nhk, { timeshiftEnabled: true }),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex, { timeshiftEnabled: true }),
        ],
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.join('\n')).toMatch(/全録用のチューナーが足りない/);
    // DBは変わっていない
    const [nhk] = await db.select().from(channels).where(eq(channels.id, ch.nhk));
    expect(nhk?.timeshiftEnabled).toBe(false);
    expect(await db.select().from(configRevisions)).toHaveLength(0);
    expect(rec.enqueued).toEqual([]);
  });

  it('保存の中身：行の更新、版の状態、次の保存で前のpendingが置き換わる、画質のみの変更では版ができない', async () => {
    const rec = recorder();
    const now = new Date('2026-11-08T03:00:00Z'); // 12:00 JST
    const first = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [
          { id: tunerA, role: 'timeshift' },
          { id: tunerB, role: 'reserve' },
        ],
        channels: [
          channelEdit(ch.nhk, { timeshiftEnabled: true, quality: 'high', retentionDays: 30 }),
          channelEdit(ch.ntv, { timeshiftEnabled: false }),
          channelEdit(ch.ex),
        ],
        applyMode: 'maintenance',
      },
      { ...rec.deps, now: () => now },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.revisions.map((r) => r.target)).toEqual(['mirakc_a']);
    expect(first.restartsTimeshift).toBe(true);
    // 日テレを外すので、DR（放送画質）が残る警告
    expect(first.warnings).toEqual([
      { kind: 'detached', channelId: ch.ntv, channelName: '日テレ１' },
    ]);
    // メンテナンス時刻（既定04:00 JST）の次の到来
    expect(first.scheduledAt?.toISOString()).toBe('2026-11-08T19:00:00.000Z');
    expect(rec.enqueued).toHaveLength(1);
    expect(rec.enqueued[0]?.scheduledAt.toISOString()).toBe('2026-11-08T19:00:00.000Z');

    const [nhk] = await db.select().from(channels).where(eq(channels.id, ch.nhk));
    expect(nhk?.timeshiftEnabled).toBe(true);
    expect(nhk?.quality).toBe('high');
    expect(nhk?.retentionDays).toBe(30);
    const [revision] = await db.select().from(configRevisions);
    expect(revision?.status).toBe('pending');
    expect(revision?.applyMode).toBe('maintenance');
    expect(revision?.createdBy).toBe(adminId);
    expect(revision?.yaml).toContain('ch_3273601024');
    expect(revision?.ringPlan).not.toBeNull();

    // 2回目：DR（放送画質）の期間を変える → 前のpendingはsuperseded、警告はring_resize
    const second = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [
          { id: tunerA, role: 'timeshift' },
          { id: tunerB, role: 'reserve' },
        ],
        channels: [
          channelEdit(ch.nhk, {
            timeshiftEnabled: true,
            ringDays: 1,
            quality: 'high',
            retentionDays: 30,
          }),
          channelEdit(ch.ntv),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      { ...rec.deps, now: () => now },
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.warnings).toEqual([
      { kind: 'ring_resize', channelName: 'NHK総合１', beforeDays: 2, afterDays: 1 },
    ]);
    expect(second.supersededIds).toEqual([first.revisions[0]?.id]);
    expect(rec.cancelled).toEqual([first.revisions[0]?.id]);
    expect(second.scheduledAt?.toISOString()).toBe(now.toISOString());
    const statuses = await db
      .select({ id: configRevisions.id, status: configRevisions.status })
      .from(configRevisions)
      .orderBy(configRevisions.id);
    expect(statuses.map((r) => r.status)).toEqual(['superseded', 'pending']);

    // 3回目：画質と保持期間だけ → 行は変わるが版はできない（全録は途切れない）
    const third = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [
          { id: tunerA, role: 'timeshift' },
          { id: tunerB, role: 'reserve' },
        ],
        channels: [
          channelEdit(ch.nhk, {
            timeshiftEnabled: true,
            ringDays: 1,
            quality: 'long',
            retentionDays: 7,
          }),
          channelEdit(ch.ntv),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      { ...rec.deps, now: () => now },
    );
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.revisions).toEqual([]);
    expect(third.scheduledAt).toBeNull();
    const [after] = await db.select().from(channels).where(eq(channels.id, ch.nhk));
    expect(after?.quality).toBe('long');
    expect(after?.retentionDays).toBe(7);
    // pendingの版は置き換わらずに残る
    expect(
      (await db.select().from(configRevisions).where(eq(configRevisions.status, 'pending'))).length,
    ).toBe(1);
  });

  it('予約・視聴用に最低限残す台数を下回る構成も保存しない。台数は設定に保存される', async () => {
    const rec = recorder();
    const result = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [
          { id: tunerA, role: 'timeshift' },
          { id: tunerB, role: 'unused' },
        ],
        channels: [
          channelEdit(ch.nhk),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
        minReserve: { gr: 1, bsCs: 0 },
      },
      rec.deps,
    );
    expect(result.ok).toBe(false);
    expect(await readSetting(db, 'tuners.min_reserve_gr')).toBe(0);

    const ok = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [
          { id: tunerA, role: 'timeshift' },
          { id: tunerB, role: 'reserve' },
        ],
        channels: [
          channelEdit(ch.nhk),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
        minReserve: { gr: 1, bsCs: 0 },
      },
      rec.deps,
    );
    expect(ok.ok).toBe(true);
    expect(await readSetting(db, 'tuners.min_reserve_gr')).toBe(1);
  });

  it('全録する局に録画先がなければ保存しない', async () => {
    const rec = recorder();
    const result = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [
          { id: tunerA, role: 'timeshift' },
          { id: tunerB, role: 'reserve' },
        ],
        channels: [
          channelEdit(ch.nhk, { timeshiftEnabled: true, ringStorageId: null }),
          channelEdit(ch.ntv),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.join('\n')).toMatch(/録画先/);
  });
});

describe('全録のチューナーの割り当ての固定（docs/design/timeshift-hot-change.md §4.2）', () => {
  /** 版の設定の、局（service-id）ごとのチューナーの名前 */
  const tunersIn = (yaml: string | undefined) =>
    Object.fromEntries(
      [...(yaml ?? '').matchAll(/service-id: (\d+)[\s\S]*?tuner: (\S+)/g)].map((m) => [
        Number(m[1]),
        m[2],
      ]),
    );

  it('局を足しても、最後の版で録っている局のチューナーは変えない。割り当て直しは移る局を警告に出す', async () => {
    const rec = recorder();
    const [host] = await db.select().from(tunerHosts);
    if (host === undefined) throw new Error('準備に失敗した');
    // 順番が先頭のチューナーを足す（固定しないと、名前順で前の電波がこれを取る）
    const [first] = await db
      .insert(tuners)
      .values({
        hostId: host.id,
        name: 'pt3-t0',
        band: 'gr',
        role: 'timeshift',
        command: 'recdvb 0',
        sortOrder: 0,
      })
      .returning();
    // 予約・視聴用を1台残す（全部を全録用にすると、台数の検証で保存できない）
    const [spare] = await db
      .insert(tuners)
      .values({
        hostId: host.id,
        name: 'pt3-t4',
        band: 'gr',
        role: 'reserve',
        command: 'recdvb 4',
        sortOrder: 9,
      })
      .returning();
    if (first === undefined || spare === undefined) throw new Error('準備に失敗した');
    const roles = (third: 'timeshift' | 'reserve') => [
      { id: first.id, role: 'timeshift' as const },
      { id: tunerA, role: 'timeshift' as const },
      { id: tunerB, role: third },
      { id: spare.id, role: 'reserve' as const },
    ];

    // 1回目：NHK（GR27）と日テレ（GR25）。名前順にGR25 → pt3-t0、GR27 → pt3-t1
    const saved = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: roles('reserve'),
        channels: [
          channelEdit(ch.nhk, { timeshiftEnabled: true }),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(saved.ok).toBe(true);
    const [applied] = await db.select().from(configRevisions);
    expect(tunersIn(applied?.yaml)).toEqual({
      3273801040: 'server1-pt3-t0',
      3273601024: 'server1-pt3-t1',
    });
    await db
      .update(configRevisions)
      .set({ status: 'applied', appliedAt: new Date() })
      .where(eq(configRevisions.id, applied?.id ?? 0));

    const loaded = await loadRecordingSettings(db);
    expect(
      [...loaded.pinnedTuners].sort((a, b) => a.transportGroup.localeCompare(b.transportGroup)),
    ).toEqual([
      { transportGroup: 'GR25', tunerId: first.id },
      { transportGroup: 'GR27', tunerId: tunerA },
    ]);

    // 2回目：pt3-t3も全録用にしてテレ朝（GR24）を足す。固定しなければGR24がpt3-t0を取り、2局とも移る
    const input = {
      tuners: roles('timeshift'),
      channels: [
        channelEdit(ch.nhk, { timeshiftEnabled: true }),
        channelEdit(ch.ntv, { timeshiftEnabled: true }),
        channelEdit(ch.ex, { timeshiftEnabled: true }),
      ],
      applyMode: 'maintenance' as const,
    };
    const added = await saveRecordingSettings(db, adminId, input, rec.deps);
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.warnings.filter((w) => w.kind === 'tuner_moved')).toEqual([]);
    const [pending] = await db
      .select()
      .from(configRevisions)
      .where(and(eq(configRevisions.status, 'pending'), eq(configRevisions.target, 'mirakc_a')));
    expect(tunersIn(pending?.yaml)).toEqual({
      3273801040: 'server1-pt3-t0',
      3273601024: 'server1-pt3-t1',
      3274201064: 'server1-pt3-t3',
    });
    // チューナー別のmirakcの一覧（docs/design/timeshift-hot-change.md §4.6）：ポートはチューナーのidの順に渡す。前の版のチューナー別のmirakcのポートは
    // そのまま、足したチューナー別のmirakc（pt3-t3）は空いている次のポート
    const portsOf = (value: unknown) =>
      Object.fromEntries(
        (parseTimeshiftLayout(value)?.shards ?? []).map((shard) => [shard.name, shard.port]),
      );
    expect(portsOf(applied?.shards)).toEqual({ [`t${tunerA}`]: 40780, [`t${first.id}`]: 40781 });
    expect(portsOf(pending?.shards)).toEqual({
      [`t${tunerA}`]: 40780,
      [`t${first.id}`]: 40781,
      [`t${tunerB}`]: 40782,
    });
    // 画面の割り当ての表示も同じになる
    const shown = planTunersOf(await loadRecordingSettings(db));
    expect(shown.assignment.assignments.find((a) => a.transportGroup === 'GR24')?.tunerId).toBe(
      tunerB,
    );

    // 割り当て直し：順番どおり（GR24 → pt3-t0、GR25 → pt3-t1、GR27 → pt3-t3）。今の割り当ては反映待ちの2回目の版
    // （テレ朝はpt3-t3）なので、3局とも移る局として警告に出る
    const reassigned = await saveRecordingSettings(
      db,
      adminId,
      { ...input, reassign: true },
      rec.deps,
    );
    expect(reassigned.ok).toBe(true);
    if (!reassigned.ok) return;
    expect(
      reassigned.warnings
        .filter((w) => w.kind === 'tuner_moved')
        .map((w) => w.channelName)
        .sort(),
    ).toEqual(['NHK総合１', 'テレビ朝日', '日テレ１']);
    const [latest] = await db
      .select()
      .from(configRevisions)
      .where(and(eq(configRevisions.status, 'pending'), eq(configRevisions.target, 'mirakc_a')));
    expect(tunersIn(latest?.yaml)).toEqual({
      3274201064: 'server1-pt3-t0',
      3273801040: 'server1-pt3-t1',
      3273601024: 'server1-pt3-t3',
    });
  });
});

describe('チューナーごとの全録の保存（途切れる局だけを示し、途切れなければすぐ反映）', () => {
  it('途切れる局がない変更は時刻を選ばせずにすぐ反映し、途切れる局がある変更は選んだ時刻に反映して局の名前を返す', async () => {
    await writeSetting(db, 'mirakc.timeshift_layout', 'shards');
    const rec = recorder();
    const now = new Date('2026-11-08T03:00:00Z'); // 12:00 JST
    const [host] = await db.select().from(tunerHosts);
    if (host === undefined) throw new Error('準備に失敗した');
    // 予備の全録用のチューナー（日テレはpt3-t1で録っている）
    const [spare] = await db
      .insert(tuners)
      .values({
        hostId: host.id,
        name: 'pt3-t0',
        band: 'gr',
        role: 'timeshift',
        command: 'recdvb 0',
        sortOrder: 0,
      })
      .returning();
    if (spare === undefined) throw new Error('準備に失敗した');
    const roles = [
      { id: tunerA, role: 'timeshift' as const },
      { id: tunerB, role: 'reserve' as const },
      { id: spare.id, role: 'timeshift' as const },
    ];

    // 今の全録（日テレのみ）を反映済みにする（版のポートと割り当てが、次の保存の基準になる）
    const base = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: roles,
        channels: [
          channelEdit(ch.nhk),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'now',
      },
      { ...rec.deps, now: () => now, forceAllTargets: true },
    );
    expect(base.ok).toBe(true);
    await db.update(configRevisions).set({ status: 'applied', appliedAt: now });

    // NHKを予備のチューナーで足す：日テレのmirakcは変わらない → メンテナンス時刻を選んでも、すぐ反映する
    const added = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: roles,
        channels: [
          channelEdit(ch.nhk, { timeshiftEnabled: true }),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'maintenance',
      },
      { ...rec.deps, now: () => now },
    );
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.immediate).toBe(true);
    expect(added.interruptedTimeshift).toEqual([]);
    expect(added.scheduledAt?.toISOString()).toBe(now.toISOString());
    const [first] = await db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.target, 'mirakc_a'));
    expect(first?.applyMode).toBe('now');
    await db
      .update(configRevisions)
      .set({ status: 'applied', appliedAt: now })
      .where(eq(configRevisions.id, first?.id ?? 0));

    // 日テレのDRを残す期間を変える：日テレのmirakcだけが変わる → 選んだメンテナンス時刻に反映し、日テレだけを示す
    const resized = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: roles,
        channels: [
          channelEdit(ch.nhk, { timeshiftEnabled: true }),
          channelEdit(ch.ntv, { timeshiftEnabled: true, ringDays: 1 }),
          channelEdit(ch.ex),
        ],
        applyMode: 'maintenance',
      },
      { ...rec.deps, now: () => now },
    );
    expect(resized.ok).toBe(true);
    if (!resized.ok) return;
    expect(resized.immediate).toBe(false);
    expect(resized.interruptedTimeshift).toEqual(['日テレ１']);
    expect(resized.scheduledAt?.toISOString()).toBe('2026-11-08T19:00:00.000Z');

    // 反映待ちの全録の版があるあいだは、途切れない変更でもすぐには反映しない（反映待ちの分も含めて置き換えるため）
    const whilePending = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: roles,
        channels: [
          channelEdit(ch.nhk, { timeshiftEnabled: true, quality: 'high' }),
          channelEdit(ch.ntv, { timeshiftEnabled: true, ringDays: 1 }),
          channelEdit(ch.ex),
        ],
        applyMode: 'maintenance',
      },
      { ...rec.deps, now: () => now },
    );
    expect(whilePending.ok).toBe(true);
    if (!whilePending.ok) return;
    expect(whilePending.immediate).toBe(false);

    // 画面の読み出しにも、全録の形とポートが入る（保存の前の見積もりに使う）
    const loaded = await loadRecordingSettings(db);
    expect(loaded.timeshiftLayout).toBe('shards');
    expect(loaded.shardPorts.length).toBeGreaterThan(0);
  });
});

describe('リングのチャンクの大きさ', () => {
  it('すでにあるリングは前の大きさのまま（DRが消える警告も出ない）、新しく足した局は新しい大きさ', async () => {
    const rec = recorder();
    // 日テレを前の大きさ（154,009,600バイト、間1つ）で作ってある、反映済みの版
    await db.insert(configRevisions).values({
      target: 'mirakc_a',
      yaml: 'server: {}\n',
      ringPlan: {
        version: 1,
        entries: [
          {
            recorder: 'ch_3273801040',
            mirakcServiceId: 3273801040,
            tsFile: '/srv/mirune/ring/hdd0/3273801040.ts',
            dataFile: '/srv/mirune/ring/hdd0/3273801040.json',
            chunkSize: 154_009_600,
            numChunks: 2339,
            numReserves: 1,
            sizeBytes: 154_009_600 * 2339,
          },
        ],
      },
      hash: 'x',
      applyMode: 'now',
      scheduledAt: new Date(),
      appliedAt: new Date(),
      status: 'applied',
    });
    const [host] = await db.select().from(tunerHosts);
    if (host === undefined) throw new Error('準備に失敗した');
    const [spare] = await db
      .insert(tuners)
      .values({
        hostId: host.id,
        name: 'pt3-t0',
        band: 'gr',
        role: 'timeshift',
        command: 'recdvb 0',
        sortOrder: 9,
      })
      .returning();
    if (spare === undefined) throw new Error('準備に失敗した');
    const saved = await saveRecordingSettings(
      db,
      adminId,
      {
        tuners: [
          { id: tunerA, role: 'timeshift' },
          { id: tunerB, role: 'reserve' },
          { id: spare.id, role: 'timeshift' },
        ],
        channels: [
          channelEdit(ch.nhk, { timeshiftEnabled: true }),
          channelEdit(ch.ntv, { timeshiftEnabled: true }),
          channelEdit(ch.ex),
        ],
        applyMode: 'maintenance',
        minReserve: { gr: 0, bsCs: 0 },
      },
      rec.deps,
    );
    if (!saved.ok) throw new Error(saved.issues.join('、'));
    expect(saved.warnings.filter((w) => w.kind === 'ring_resize')).toEqual([]);
    const [pending] = await db
      .select()
      .from(configRevisions)
      .where(and(eq(configRevisions.status, 'pending'), eq(configRevisions.target, 'mirakc_a')));
    const entries = (
      pending?.ringPlan as {
        entries: {
          mirakcServiceId: number;
          chunkSize: number;
          numReserves: number;
          sizeBytes: number;
        }[];
      }
    ).entries;
    expect(entries.find((e) => e.mirakcServiceId === 3273801040)).toMatchObject({
      chunkSize: 154_009_600,
      numReserves: 1,
      sizeBytes: 154_009_600 * 2339,
    });
    expect(entries.find((e) => e.mirakcServiceId === 3273601024)).toMatchObject({
      chunkSize: 38_502_400,
      numReserves: 4,
    });
    // 画面の読み出しにも入る（保存の前の見積もりを同じにする）。いまは反映待ちの版の2局
    const rings = (await loadRecordingSettings(db)).previousRings;
    expect(rings.map((r) => r.chunkSize).sort((a, b) => a - b)).toEqual([38_502_400, 154_009_600]);
  });
});

describe('残す時間帯', () => {
  it('局ごとのビット列を保存する。知らない局は数えない', async () => {
    const updated = await saveKeepHours(db, {
      channels: [
        { id: ch.ntv, keepHoursMask: 0b111100 },
        { id: 999_999, keepHoursMask: 0 },
      ],
    });
    expect(updated).toBe(1);
    const [row] = await db.select().from(channels).where(eq(channels.id, ch.ntv));
    expect(row?.keepHoursMask).toBe(0b111100);
    expect(await db.select().from(configRevisions)).toHaveLength(0);
  });
});

describe('通知の設定', () => {
  it('DiscordのURLのみ受け付け、読み出しは設定済みかどうかだけを返す', async () => {
    const bad = await saveNotifySettings(db, { webhookUrl: 'https://example.com/hook' });
    expect(bad).toEqual({ ok: false, error: 'invalid_url' });
    for (const webhookUrl of [
      'https://discord.com/api/webhooks/123456/abc?x=1',
      'https://discord.com:8443/api/webhooks/123456/abc',
    ]) {
      expect(await saveNotifySettings(db, { webhookUrl })).toEqual({
        ok: false,
        error: 'invalid_url',
      });
    }
    expect(await createTestNotification(db)).toEqual({ error: 'no_webhook' });

    const good = await saveNotifySettings(db, {
      webhookUrl: 'https://discord.com/api/webhooks/123456/abcDEF_-xyz',
    });
    expect(good).toEqual({ ok: true, configured: true });
    expect(
      await saveNotifySettings(db, { webhookUrl: 'https://ptb.discord.com/api/webhooks/1/a' }),
    ).toEqual({ ok: true, configured: true });
    await saveNotifySettings(db, {
      webhookUrl: 'https://discord.com/api/webhooks/123456/abcDEF_-xyz',
    });
    const loaded = await loadNotifySettings(db);
    expect(loaded.configured).toBe(true);
    expect(JSON.stringify(loaded)).not.toContain('abcDEF');

    const created = await createTestNotification(db, new Date('2026-11-08T03:00:00Z'));
    expect('id' in created).toBe(true);
    const [row] = await db.select().from(notifications);
    expect(row?.kind).toBe('test');
    expect(row?.sentAt).toBeNull();

    await saveNotifySettings(db, { webhookUrl: null });
    expect((await loadNotifySettings(db)).configured).toBe(false);
  });
});

describe('自動削除とバックアップの設定', () => {
  it('まとめて保存し、同じ形で読める', async () => {
    const before = await loadRetentionSettings(db);
    expect(before.maintenanceTime).toBe('04:00');
    await saveRetentionSettings(db, {
      ...before,
      retentionEnabled: false,
      freeThresholdPercent: 10,
      backupTime: '02:30',
      keepDaily: 14,
    });
    const after = await loadRetentionSettings(db);
    expect(after.retentionEnabled).toBe(false);
    expect(after.freeThresholdPercent).toBe(10);
    expect(after.backupTime).toBe('02:30');
    expect(after.keepDaily).toBe(14);
  });
});

describe('変換の設定', () => {
  it('ソフトウェアは選べる。そのマシンで使えないと分かっているエンコーダーは保存できず、ソフトウェアへの切り替えを保存できる', async () => {
    const [worker] = await db
      .insert(workers)
      .values({
        name: 'cpu-box',
        roles: ['coordinator', 'encoder'],
        flavor: 'cpu',
        capabilities: { encoders: ['software'] },
      })
      .returning();
    if (worker === undefined) throw new Error('準備に失敗した');
    const input = { concurrency: 1, windowStart: null, windowEnd: null };
    expect(await saveWorkerSettings(db, worker.id, { ...input, encodeBackend: 'nvenc' })).toEqual({
      ok: false,
      error: 'unavailable',
    });
    const saved = await saveWorkerSettings(db, worker.id, {
      ...input,
      encodeBackend: 'software',
      softwareFallback: true,
    });
    expect(saved.ok && saved.settings).toMatchObject({
      encodeBackend: 'software',
      softwareFallback: true,
    });
    // 省けば変えない。自動は、使えるものがなくても保存できる（変換は始めず、通知する）
    const kept = await saveWorkerSettings(db, worker.id, { ...input, encodeBackend: 'auto' });
    expect(kept.ok && kept.settings.softwareFallback).toBe(true);
    const [row] = await db.select().from(workers).where(eq(workers.id, worker.id));
    expect(row?.softwareFallback).toBe(true);
    // 画面に出す値
    const loaded = (await loadEncodingSettings(db)).workers.find((w) => w.id === worker.id);
    expect(loaded).toMatchObject({ softwareFallback: true, availableEncoders: ['software'] });
  });

  it('QSV・AMDも保存できる。同時数・時間帯が片方だけなら保存できない', async () => {
    const [worker] = await db
      .insert(workers)
      .values({ name: 'server1', roles: ['coordinator', 'encoder'], flavor: 'nvidia' })
      .returning();
    if (worker === undefined) throw new Error('準備に失敗した');
    expect(
      (
        await saveWorkerSettings(db, worker.id, {
          encodeBackend: 'qsv',
          concurrency: 1,
          windowStart: null,
          windowEnd: null,
        })
      ).ok,
    ).toBe(true);
    expect(
      await saveWorkerSettings(db, worker.id, {
        encodeBackend: 'nvenc',
        concurrency: 2,
        windowStart: 1,
        windowEnd: null,
      }),
    ).toEqual({ ok: false, error: 'invalid_window' });
    const saved = await saveWorkerSettings(db, worker.id, {
      encodeBackend: 'nvenc',
      concurrency: 2,
      windowStart: 1,
      windowEnd: 7,
    });
    expect(saved.ok).toBe(true);
    // 再生用のエンコーダーは省けば変えず、保存した値が設定として返る
    expect(saved.ok && saved.settings.streamBackend).toBe('auto');
    const streamQsv = await saveWorkerSettings(db, worker.id, {
      encodeBackend: 'nvenc',
      streamBackend: 'qsv',
      concurrency: 2,
      windowStart: null,
      windowEnd: null,
    });
    expect(streamQsv.ok && streamQsv.settings.streamBackend).toBe('qsv');
    const software = await saveWorkerSettings(db, worker.id, {
      encodeBackend: 'nvenc',
      streamBackend: 'software',
      concurrency: 2,
      windowStart: 1,
      windowEnd: 7,
    });
    expect(software.ok && software.settings.streamBackend).toBe('software');
    const kept = await saveWorkerSettings(db, worker.id, {
      encodeBackend: 'nvenc',
      concurrency: 2,
      windowStart: 1,
      windowEnd: 7,
    });
    expect(kept.ok && kept.settings.streamBackend).toBe('software');
    const loaded = await loadEncodingSettings(db);
    expect(loaded.workers[0]?.streamBackend).toBe('software');
    expect(loaded.workers[0]?.concurrency).toBe(2);
    expect(loaded.workers[0]?.windowStart).toBe(1);
    // 心拍がないので使えるworkerはなく、見積もりはnoWorker
    expect(loaded.capacity.noWorker).toBe(true);
    expect(loaded.contentHoursPerDay).toBe(24); // 日テレ1局 × 24時間
  });
});

describe('再生の設定', () => {
  it('このMiruneの行の既定の解像度と互換性の設定を読む（表示名は返さない）', async () => {
    expect(await getMySettings(db, adminId)).toEqual({
      defaultResolution: '1080p',
      preferCompatibility: false,
    });
  });
});

describe('全録の状態', () => {
  it('局ごとの状態と、全体の空き容量・DR（放送画質）の合計を返す', async () => {
    const status = await loadRecordingStatus(db, new Date('2026-11-08T03:00:00Z'));
    const ntv = status.channels.find((c) => c.name === '日テレ１');
    expect(ntv?.timeshiftEnabled).toBe(true);
    expect(ntv?.recording).toBe(false);
    expect(ntv?.tunerName).toBe('チューナー1');
    expect(ntv?.isSub).toBe(false);
    // 全録していないサブチャンネルには、同じ電波を録っていても「使うチューナー」を出さない
    const sub = status.channels.find((c) => c.name === '日テレ２');
    expect(sub?.isSub).toBe(true);
    expect(sub?.number).toBe('042');
    expect(sub?.tunerName).toBeNull();
    expect(ntv?.keepHoursMask).toBe(16_777_215);
    expect(status.storages).toHaveLength(2);
    expect(status.keptBroadcast.kept.programs).toBe(0);
    expect(status.history).toEqual([]);
  });

  describe('ドロップとエラー（通知と同じ基準）', () => {
    const NOW = new Date('2026-11-10T03:00:00Z'); // 日本時間の11/10 12:00
    let sequence = 0;

    /** 日テレ１の変換済みの番組を1本。startは日本時間 */
    async function add(
      start: string,
      minutes: number,
      tei: number,
      cc: number,
      name = '番組',
      scrambled: number | null = null,
    ) {
      sequence += 1;
      const programId = 327380104010000 + sequence;
      const startAt = new Date(start);
      await db
        .insert(programs)
        .overridingSystemValue()
        .values({
          id: programId,
          mirakcProgramId: programId,
          channelId: ch.ntv,
          eventId: sequence,
          startAt,
          endAt: new Date(startAt.getTime() + minutes * 60_000),
          durationMs: minutes * 60_000,
          name: `${name}${sequence}`,
        });
      await db.insert(programMedia).values(
        await withRecording(db, {
          programId,
          kind: 'converted',
          status: 'ready',
          quality: 'standard',
          durationMs: minutes * 60_000,
          sizeBytes: 1,
          mirakcRecorder: 'ch_3273801040',
          mirakcRecordId: sequence,
          recordedFrom: startAt,
          recordedTo: new Date(startAt.getTime() + minutes * 60_000),
          sourceTei: tei,
          sourceCcErrors: cc,
          sourceScrambled: scrambled,
        }),
      );
    }

    const ntv = async () =>
      (await loadRecordingStatus(db, NOW)).channels.find((c) => c.name === '日テレ１');

    it('1件でもあれば数える、をやめて、1分あたりの基準を超えた番組のみを数える', async () => {
      await add('2026-11-10T09:00:00+09:00', 60, 40, 20); // 1.0件/分（平常）
      await add('2026-11-10T10:00:00+09:00', 60, 10, 5); // 件数の下限に満たない
      const channel = await ntv();
      expect(channel?.signalToday).toBeNull();
      expect(channel?.signalWeek).toBeNull();
    });

    it('今日と直近7日に分けて、基準を超えた番組の数と内訳を返す', async () => {
      await add('2026-11-10T09:00:00+09:00', 60, 900, 300); // 20件/分（今日）
      await add('2026-11-10T10:00:00+09:00', 30, 600, 0); // 20件/分（今日）
      await add('2026-11-06T20:00:00+09:00', 60, 0, 600); // 10件/分（7日間のうち）
      await add('2026-11-03T20:00:00+09:00', 60, 1200, 0); // 7日より前（数えない）
      const channel = await ntv();
      expect(channel?.signalToday).toMatchObject({
        programs: 2,
        tei: 1500,
        ccErrors: 300,
        cause: 'reception',
      });
      expect(channel?.signalWeek).toMatchObject({
        programs: 3,
        tei: 1500,
        ccErrors: 900,
        cause: 'reception',
      });
    });

    it('どちらが多いかで原因の見立てが変わる（ドロップのみならloss）', async () => {
      await add('2026-11-10T09:00:00+09:00', 60, 0, 398);
      expect((await ntv())?.signalToday).toMatchObject({ programs: 1, tei: 0, cause: 'loss' });
    });

    it('基準（notify.signal_error_per_minute）を変えると、数える番組が変わる', async () => {
      await add('2026-11-10T09:00:00+09:00', 60, 0, 120); // 2件/分
      expect((await ntv())?.signalToday).toBeNull();
      await writeSetting(db, 'notify.signal_error_per_minute', 1.5);
      expect((await ntv())?.signalToday?.programs).toBe(1);
    });

    it('スクランブルが残った番組を、エラー・ドロップとは別に数える。契約していない局は数えない', async () => {
      await add('2026-11-10T09:00:00+09:00', 60, 0, 0, '番組', 600); // 10件/分（今日）
      await add('2026-11-10T10:00:00+09:00', 60, 0, 0, '番組', 20); // 件数の下限に満たない
      await add('2026-11-10T11:00:00+09:00', 60, 0, 0, '番組', 120); // 2件/分（基準に満たない）
      await add('2026-11-06T20:00:00+09:00', 60, 0, 0, '番組', 600); // 7日間のうち
      const channel = await ntv();
      expect(channel).toMatchObject({ scrambleToday: 1, scrambleWeek: 2 });
      expect(channel?.signalToday).toBeNull();
      await db.update(channels).set({ access: 'none' }).where(eq(channels.id, ch.ntv));
      expect(await ntv()).toMatchObject({ scrambleToday: 0, scrambleWeek: 0 });
    });

    it('スクランブルの数を内訳に足す。基準の判定には入らず、契約していない局では0にする', async () => {
      await add('2026-11-10T09:00:00+09:00', 60, 0, 120, '番組', 5000); // 2件/分（基準の5件に満たない）
      expect((await ntv())?.signalToday).toBeNull();
      await add('2026-11-10T10:00:00+09:00', 60, 900, 300, '番組', 40);
      expect((await ntv())?.signalToday).toMatchObject({ programs: 1, scrambled: 40 });
      await db.update(channels).set({ access: 'none' }).where(eq(channels.id, ch.ntv));
      expect((await ntv())?.signalToday).toMatchObject({ programs: 1, scrambled: 0 });
    });

    it('ネットワーク越しのマシンで受信している局は、そのマシンの呼び名を返す', async () => {
      expect((await ntv())?.remoteHost).toBeNull();
      const [remote] = await db
        .insert(tunerHosts)
        .values({
          name: 'tuner-pc',
          kind: 'mirakurun',
          baseUrl: 'http://192.0.2.20:40772',
          displayName: 'チューナーPC',
        })
        .returning();
      await db
        .update(tuners)
        .set({ hostId: remote?.id ?? 0 })
        .where(eq(tuners.id, tunerA));
      expect((await ntv())?.remoteHost).toBe('チューナーPC');
    });
  });
});

describe('データ放送を残す設定', () => {
  it('既定は残す。保存した値を読み戻せる', async () => {
    expect(await loadKeepDataBroadcast(db)).toBe(true);
    await saveKeepDataBroadcast(db, false);
    expect(await loadKeepDataBroadcast(db)).toBe(false);
    await saveKeepDataBroadcast(db, true);
    expect(await loadKeepDataBroadcast(db)).toBe(true);
  });
});
