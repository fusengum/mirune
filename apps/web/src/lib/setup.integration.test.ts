import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  configRevisions,
  createDb,
  importServices,
  readSetting,
  resetDatabase,
  runMigrations,
  seed,
  settings,
  setupTasks,
  storages,
  tunerHosts,
  tuners,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { localTunerCommand } from '@mirune/shared/domain';
import {
  addStorage,
  createHost,
  createSetupTask,
  deleteHost,
  ensureSetupStorages,
  loadSetupData,
  replaceTuners,
  saveDraft,
  saveRoles,
  saveStep,
  startRecording,
  loadSetupTask,
  startScan,
  updateHost,
} from './setup';
import { loadCustomCommandPolicy } from './custom-command';
import { decideSetupView, loadSetupGate, readSetupState } from './setup-state';
import { type TestService, startTestPostgres, ensureTestViewer } from '@mirune/shared/testing';

/*
 * 初期設定ウィザードの結合テスト（本物のPostgres）：何も設定していないDBから、ウィザードのAPIの中身だけで
 * 全録の設定（マシン、チューナー、局、保存先、下書き）が作られ、「全録を始める」でmirakcの設定の版ができること。
 * 設定済みのDB（管理コマンドで全録を始めた環境）ではウィザードが出ないこと。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let adminId: number;
let memberId: number;

const services = [
  {
    id: 3273601024,
    networkId: 32736,
    serviceId: 1024,
    type: 1,
    name: 'NHK総合１',
    remoteControlKeyId: 1,
    channel: { type: 'GR', channel: '27' },
  },
  {
    id: 3273801040,
    networkId: 32738,
    serviceId: 1040,
    type: 1,
    name: '日テレ１',
    remoteControlKeyId: 4,
    channel: { type: 'GR', channel: '25' },
  },
  {
    id: 3273801041,
    networkId: 32738,
    serviceId: 1041,
    type: 1,
    name: '日テレ２',
    remoteControlKeyId: 4,
    channel: { type: 'GR', channel: '25' },
  },
];

const noQueue = { enqueue: () => Promise.resolve() };
const ROOTS = { ring: '/srv/mirune/ring', archive: '/srv/mirune/archive' };

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 8 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  adminId = (await ensureTestViewer(db)).id;
  memberId = (
    await db.insert(users).values({ login: 'viewer:2', displayName: 'ユーザー' }).returning()
  )[0]!.id;
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await db.execute(
    sql`truncate table config_revisions, setup_tasks, channel_health, notifications, program_media, programs, channels, tuners, tuner_hosts, storages, workers restart identity cascade`,
  );
  await db.delete(settings);
  await seed(db);
});

/** 保存先の確認（probe-storage）が済んだ作業の行を、workerの代わりに作る */
async function probedTask(
  kind: 'ring' | 'archive',
  path: string,
  writable = true,
): Promise<number> {
  const created = await createSetupTask(
    db,
    adminId,
    { kind: 'probe-storage', storageKind: kind, path },
    noQueue,
  );
  await db
    .update(setupTasks)
    .set({
      status: 'done',
      result: {
        kind: 'probe-storage',
        totalBytes: 3e12,
        freeBytes: 2.5e12,
        usedBytes: 5e11,
        writable,
      },
      finishedAt: new Date(),
    })
    .where(eq(setupTasks.id, created.id));
  return created.id;
}

/** 置き場所の確認（probe-storage）の作業の行 */
async function probeTasks() {
  return db.select().from(setupTasks).where(eq(setupTasks.kind, 'probe-storage'));
}

/** 自動の登録が頼んだ確認の作業を、workerの代わりに終わらせる */
async function finishProbe(
  kind: 'ring' | 'archive',
  result: { writable: boolean; notWritableReason?: 'permission' | 'read_only' } = {
    writable: true,
  },
): Promise<void> {
  const rows = await probeTasks();
  const row = rows.find(
    (r) => r.status === 'queued' && (r.params as { storageKind?: string }).storageKind === kind,
  );
  if (row === undefined) throw new Error(`${kind}の確認の作業がない`);
  await db
    .update(setupTasks)
    .set({
      status: 'done',
      result: {
        kind: 'probe-storage',
        totalBytes: 3e12,
        freeBytes: 2.5e12,
        usedBytes: 5e11,
        ...result,
      },
      finishedAt: new Date(),
    })
    .where(eq(setupTasks.id, row.id));
}

/** マシンとチューナー → 局の取り込み → 下書き → 保存先 → 開始。版ができて完了になるまでの、ウィザードの流れ */
async function completeSetupFlow(): Promise<void> {
  // 手順2：このマシンとPT3（検出したチューナー）
  const host = await createHost(db, { kind: 'local', displayName: '書斎のPC', baseUrl: null });
  if (!host.ok) throw new Error(host.error);
  // DVBドライバーのPT3：adapter0・2がBS・CS、1・3が地デジ
  const generated = [
    { name: 's1', band: 'bs_cs' as const, device: '/dev/dvb/adapter0/frontend0' },
    { name: 't1', band: 'gr' as const, device: '/dev/dvb/adapter1/frontend0' },
    { name: 's2', band: 'bs_cs' as const, device: '/dev/dvb/adapter2/frontend0' },
    { name: 't2', band: 'gr' as const, device: '/dev/dvb/adapter3/frontend0' },
  ];
  const replaced = await replaceTuners(db, host.id, {
    preset: 'PT3',
    tuners: generated.map((t) => ({
      name: t.name,
      band: t.band,
      role: 'timeshift',
      command: localTunerCommand(t.device),
      remoteIndex: null,
    })),
  });
  expect(replaced).toEqual({ ok: true, count: 4 });
  const tunerRows = await db.select().from(tuners).orderBy(tuners.sortOrder);
  expect(tunerRows.map((t) => t.name)).toEqual(['s1', 't1', 's2', 't2']);
  expect(tunerRows[1]?.command).toBe(
    'mirune-tune /dev/dvb/adapter1/frontend0 {{{channel_type}}} {{{channel}}}',
  );
  const hostRow = (await db.select().from(tunerHosts))[0];
  expect(hostRow?.name).toBe('local');
  expect(hostRow?.displayName).toBe('書斎のPC');

  // 用途：地デジの1本を予約・視聴用に（Bを用意する構成）
  const t2 = tunerRows.find((t) => t.name === 't2');
  if (t2 === undefined) throw new Error('t2');
  await saveRoles(db, {
    tuners: [{ id: t2.id, role: 'reserve' }],
    deployment: { manageMirakcB: true, sharedMirakurun: false },
  });
  expect(await readSetting(db, 'deployment.pattern')).toBe(1);
  expect(await readSetting(db, 'deployment.manage_mirakc_b')).toBe(true);

  // 手順3：検出の作業を頼む（workerの代わりに、同じ取り込みの関数で局を入れる）
  const scan = await startScan(db, adminId, { includeBsCs: true, lnbPower: true }, noQueue);
  expect(scan.ok).toBe(true);
  if (!scan.ok) throw new Error(scan.error);
  const [task] = await db.select().from(setupTasks).where(eq(setupTasks.id, scan.taskId));
  expect(task?.kind).toBe('scan-channels');
  expect(task?.params).toEqual({ includeBsCs: true, reuse: false });
  expect((await readSetupState(db)).draft).toMatchObject({
    scanBsCs: true,
    scanLnbPower: true,
    scanTaskId: scan.taskId,
  });
  // 給電は、このマシンのBS・CSのチューナーだけに書く（検出が見るのはDBの値）
  expect(
    (await db.select().from(tuners)).map((t) => [t.name, t.band !== 'gr', t.lnbPower]),
  ).toEqual(
    expect.arrayContaining([
      ['s1', true, true],
      ['s2', true, true],
      ['t1', false, false],
    ]),
  );
  // 動いている検出があるうちは、もう1つ始めない
  expect(await startScan(db, adminId, { includeBsCs: true }, noQueue)).toEqual({
    ok: false,
    error: 'running',
  });
  await importServices(db, services, null);
  await db
    .update(setupTasks)
    .set({ status: 'done', finishedAt: new Date() })
    .where(eq(setupTasks.id, scan.taskId));
  const channelRows = await db.select().from(channels).orderBy(channels.sortOrder);
  expect(channelRows).toHaveLength(3);
  expect(channelRows.every((c) => !c.timeshiftEnabled)).toBe(true);

  // 手順4：下書き（局の表には書かない）。地デジの全録用はt1の1本なので、同じ電波（GR25）の日テレ１・２を全録にする
  const nhk = channelRows.find((c) => c.name === 'NHK総合１');
  const ntv = channelRows.find((c) => c.name === '日テレ１');
  const ntv2 = channelRows.find((c) => c.name === '日テレ２');
  if (nhk === undefined || ntv === undefined || ntv2 === undefined) throw new Error('局');
  await saveDraft(db, {
    defaults: { ringDays: 1, quality: 'high', retentionDays: 21 },
    keepHoursMode: 'pick',
    channels: {
      [String(ntv.id)]: {
        timeshiftEnabled: true,
        ringDays: 1,
        quality: 'high',
        retentionDays: 21,
        keepHoursMask: 0b111111111111000000000000,
        ringStorageId: null,
      },
      [String(ntv2.id)]: {
        timeshiftEnabled: true,
        ringDays: 1.5,
        quality: 'standard',
        retentionDays: 14,
        keepHoursMask: 16_777_215,
        ringStorageId: null,
      },
    },
  });
  expect((await db.select().from(channels)).every((c) => !c.timeshiftEnabled)).toBe(true);

  // 保存先：インストーラーの置き場所そのものを、自動で登録する（保存先の手順はない）
  expect(await ensureSetupStorages(db, adminId, ROOTS, noQueue)).toEqual({
    ring: { kind: 'ring', status: 'checking' },
    archive: { kind: 'archive', status: 'checking' },
  });
  // 確認が終わるまでは、何度呼んでも確認の作業を増やさない
  await ensureSetupStorages(db, adminId, ROOTS, noQueue);
  expect(await probeTasks()).toHaveLength(2);
  await finishProbe('ring');
  expect(await ensureSetupStorages(db, adminId, ROOTS, noQueue)).toEqual({
    ring: { kind: 'ring', status: 'ready' },
    archive: { kind: 'archive', status: 'checking' },
  });
  await finishProbe('archive');
  const ready = {
    ring: { kind: 'ring', status: 'ready' },
    archive: { kind: 'archive', status: 'ready' },
  };
  expect(await ensureSetupStorages(db, adminId, ROOTS, noQueue)).toEqual(ready);
  // 登録済みなら、そのまま（作業も保存先も増えない）
  expect(await ensureSetupStorages(db, adminId, ROOTS, noQueue, { retry: true })).toEqual(ready);
  expect(await probeTasks()).toHaveLength(2);
  const storageRows = await db.select().from(storages).orderBy(storages.id);
  // 置き場所そのもの（下にmainを作らない）
  expect(storageRows.map((s) => [s.kind, s.path, s.totalBytes])).toEqual([
    ['ring', '/srv/mirune/ring', 3e12],
    ['archive', '/srv/mirune/archive', 3e12],
  ]);
  const data = await loadSetupData(
    db,
    ROOTS,
    { ring: '/srv/mirune-ring', archive: null },
    { cardReader: true },
  );
  expect(data.hostPaths).toEqual({ ring: '/srv/mirune-ring', archive: null });
  // インストーラーの検出の結果は、そのまま画面に渡る（初期設定の最初の値と準備の確認に使う）
  expect(data.detected).toEqual({ cardReader: true });
  expect(data.state.draft.keepHoursMode).toBe('pick');

  // 手順7：全録を始める
  const enqueued: number[] = [];
  const result = await startRecording(db, adminId, {
    enqueue: (revisionId) => {
      enqueued.push(revisionId);
      return Promise.resolve();
    },
    cancel: () => Promise.resolve(),
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.issues.join());
  expect(result.save.restartsTimeshift).toBe(true);
  expect(result.keepHoursUpdated).toBe(3);

  const revisions = await db.select().from(configRevisions).orderBy(configRevisions.id);
  expect(revisions.map((r) => [r.target, r.status, r.applyMode])).toEqual([
    ['mirakc_a', 'pending', 'now'],
    ['mirakc_b', 'pending', 'now'],
  ]);
  expect(enqueued).toEqual(revisions.map((r) => r.id));
  const yamlA = revisions[0]?.yaml ?? '';
  expect(yamlA).toContain('name: local-t1');
  expect(yamlA).toContain('name: local-s1');
  expect(yamlA).not.toContain('name: local-t2');
  expect(yamlA).not.toContain('ch_3273601024:');
  expect(yamlA).toContain('ch_3273801040:');
  expect(yamlA).toContain('ch_3273801041:');
  expect(yamlA).toContain('ts-file: /srv/mirune/ring/3273801040.ts');
  expect(yamlA).toContain('tuner: local-t1');
  expect(revisions[1]?.yaml).toContain('name: local-t2');

  const after = await db.select().from(channels).orderBy(channels.sortOrder);
  const ntvAfter = after.find((c) => c.id === ntv.id);
  expect(ntvAfter).toMatchObject({
    timeshiftEnabled: true,
    quality: 'high',
    retentionDays: 21,
    keepHoursMask: 0b111111111111000000000000,
  });
  expect(Number(ntvAfter?.ringDays)).toBe(1);
  expect(ntvAfter?.ringStorageId).toBe(storageRows[0]?.id);
  expect(after.find((c) => c.id === ntv2.id)?.timeshiftEnabled).toBe(true);
  expect(after.find((c) => c.id === nhk.id)?.timeshiftEnabled).toBe(false);

  // 完了の印が付き、以後ウィザードは出ない
  const state = await readSetupState(db);
  expect(state.status).toBe('completed');
  expect(state.completedAt).not.toBeNull();
  expect(await loadSetupGate(db)).toEqual({ kind: 'done' });
}

describe('初期設定ウィザード：空のDBから全録を始める', () => {
  it('何も設定していなければ、開いた人には誰でもウィザードが出る', async () => {
    const gate = await loadSetupGate(db);
    expect(gate).toEqual({ kind: 'setup', step: 1 });
    expect(decideSetupView({ gate })).toBe('wizard');
    expect(memberId).not.toBe(adminId);
  });

  it('手順を進めると位置が残り、戻っても到達した手順は残る', async () => {
    expect((await saveStep(db, 3)).reached).toBe(3);
    expect((await saveStep(db, 2)).step).toBe(2);
    const state = await readSetupState(db);
    expect(state).toMatchObject({ status: 'in_progress', step: 2, reached: 3 });
    expect(await loadSetupGate(db)).toEqual({ kind: 'setup', step: 2 });
  });

  it('マシンとチューナー → 局の取り込み → 下書き → 保存先 → 開始で、版ができて完了になる', async () => {
    await completeSetupFlow();
  });

  it('局の検出：チューナーがなければ始めない。失敗の種類は結果の欄から読む', async () => {
    const noTuner = await startScan(db, adminId, { includeBsCs: false }, noQueue);
    expect(noTuner).toEqual({ ok: false, error: 'no_tuner' });
    const [host] = await db.insert(tunerHosts).values({ name: 'local', kind: 'local' }).returning();
    await db
      .insert(tuners)
      .values({ hostId: host?.id ?? 0, name: 't1', band: 'gr', role: 'timeshift' });
    const scan = await startScan(db, adminId, { includeBsCs: false, reuse: true }, noQueue);
    if (!scan.ok) throw new Error(scan.error);
    const [task] = await db.select().from(setupTasks).where(eq(setupTasks.id, scan.taskId));
    expect(task?.params).toEqual({ includeBsCs: false, reuse: true });
    // 失敗の種類はresultの欄に入り、画面が読む結果とは分かれる
    await db
      .update(setupTasks)
      .set({
        status: 'failed',
        error: '全録している局があるため、チャンネルの検出は行えない',
        result: { kind: 'failed', reason: 'timeshift' },
      })
      .where(eq(setupTasks.id, scan.taskId));
    expect(await loadSetupTask(db, scan.taskId)).toMatchObject({
      status: 'failed',
      result: null,
      errorKind: 'timeshift',
    });
  });

  it('台数が足りなければ何も変えずに理由を返す', async () => {
    const host = await createHost(db, { kind: 'local', displayName: null, baseUrl: null });
    if (!host.ok) throw new Error(host.error);
    await replaceTuners(db, host.id, {
      preset: null,
      tuners: [
        {
          name: 't1',
          band: 'gr',
          role: 'timeshift',
          command: 'mirune-tune /dev/dvb/adapter1/frontend0 {{{channel_type}}} {{{channel}}}',
          remoteIndex: null,
        },
      ],
    });
    await importServices(db, services, null);
    const rows = await db.select().from(channels);
    await saveDraft(db, {
      channels: Object.fromEntries(
        rows.map((c) => [
          String(c.id),
          {
            timeshiftEnabled: true,
            ringDays: 2,
            quality: 'standard',
            retentionDays: 14,
            keepHoursMask: 16_777_215,
            ringStorageId: null,
          },
        ]),
      ),
    });
    const ringTask = await probedTask('ring', '/srv/mirune/ring/main');
    await addStorage(db, { kind: 'ring', path: '/srv/mirune/ring/main', taskId: ringTask });
    const result = await startRecording(db, adminId, {
      enqueue: () => Promise.resolve(),
      cancel: () => Promise.resolve(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('通ってしまった');
    expect(result.issues.join('\n')).toContain('足りない');
    expect(await db.select().from(configRevisions)).toHaveLength(0);
    expect((await db.select().from(channels)).every((c) => !c.timeshiftEnabled)).toBe(true);
    expect((await readSetupState(db)).status).not.toBe('completed');
  });

  describe('チューナーの使い方の自動（既定。docs/design/settings-rethink.md §6.3）', () => {
    /** 全部を予約・視聴用で始めたgrのチューナーn台と、全録する2つの電波（3局）の下書きで、全録を始める */
    async function startWith(tunerCount: number, manageMirakcB: boolean) {
      const host = await createHost(db, { kind: 'local', displayName: null, baseUrl: null });
      if (!host.ok) throw new Error(host.error);
      await replaceTuners(db, host.id, {
        preset: null,
        tuners: Array.from({ length: tunerCount }, (_, i) => ({
          name: `t${i + 1}`,
          band: 'gr' as const,
          role: manageMirakcB ? ('reserve' as const) : ('timeshift' as const),
          command: `mirune-tune /dev/dvb/adapter${i + 1}/frontend0 {{{channel_type}}} {{{channel}}}`,
          remoteIndex: null,
        })),
      });
      await saveRoles(db, {
        tuners: [],
        roleMode: 'auto',
        deployment: { manageMirakcB, sharedMirakurun: false },
      });
      await importServices(db, services, null);
      const rows = await db.select().from(channels);
      await saveDraft(db, {
        channels: Object.fromEntries(
          rows.map((c) => [
            String(c.id),
            {
              timeshiftEnabled: true,
              ringDays: 2,
              quality: 'standard',
              retentionDays: 14,
              keepHoursMask: 16_777_215,
              ringStorageId: null,
            },
          ]),
        ),
      });
      const ringTask = await probedTask('ring', '/srv/mirune/ring/main');
      await addStorage(db, { kind: 'ring', path: '/srv/mirune/ring/main', taskId: ringTask });
      return startRecording(db, adminId, {
        enqueue: () => Promise.resolve(),
        cancel: () => Promise.resolve(),
      });
    }
    const roles = async () =>
      (await db.select().from(tuners).orderBy(tuners.sortOrder)).map((t) => t.role);

    it('予約録画と視聴もMiruneで行う構成は、サーバーが必要な分だけ全録用にし、1台を予約・視聴用に残す', async () => {
      const result = await startWith(3, true);
      expect(result.ok).toBe(true);
      expect(await roles()).toEqual(['timeshift', 'timeshift', 'reserve']);
      expect(await readSetting(db, 'tuners.role_mode')).toBe('auto');
    });

    it('チューナーを残す台数を守ると全録する局が多すぎるときは、何も変えない', async () => {
      const result = await startWith(2, true);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('通ってしまった');
      expect(result.issues.join('\n')).toContain('予約録画と視聴に使うチューナーが足りない');
      expect(await db.select().from(configRevisions)).toHaveLength(0);
      expect(await roles()).toEqual(['reserve', 'reserve']);
    });

    it('予約録画と視聴の準備をしない構成は、全部を全録用のまま空けておく', async () => {
      const result = await startWith(3, false);
      expect(result.ok).toBe(true);
      expect(await roles()).toEqual(['timeshift', 'timeshift', 'timeshift']);
    });

    it('「自分で決める」を選ぶと、決め方が手動で保存される', async () => {
      await saveRoles(db, { tuners: [], roleMode: 'manual' });
      expect(await readSetting(db, 'tuners.role_mode')).toBe('manual');
    });
  });

  it('確認の済んだ置き場所の登録（設定画面と共通）：確認と違う置き場所、書き込めない置き場所は登録しない', async () => {
    const ringTask = await probedTask('ring', '/srv/mirune/ring/main');
    expect(
      await addStorage(db, { kind: 'ring', path: '/srv/mirune/ring/other', taskId: ringTask }),
    ).toEqual({ ok: false, error: 'task_mismatch' });
    expect(
      await addStorage(db, { kind: 'ring', path: '/srv/mirune/ring/main', taskId: ringTask }),
    ).toMatchObject({ ok: true });
    const ro = await probedTask('archive', '/srv/mirune/archive/ro', false);
    expect(
      await addStorage(db, { kind: 'archive', path: '/srv/mirune/archive/ro', taskId: ro }),
    ).toEqual({ ok: false, error: 'not_writable' });
    expect((await db.select().from(storages)).map((s) => s.path)).toEqual([
      '/srv/mirune/ring/main',
    ]);
  });

  it('保存先の自動の登録：書き込めないときは理由を返して登録せず、「もう一度確認」で確認をやり直す', async () => {
    await ensureSetupStorages(db, adminId, ROOTS, noQueue);
    await finishProbe('ring', { writable: false, notWritableReason: 'permission' });
    await finishProbe('archive');
    const blocked = {
      ring: { kind: 'ring', status: 'not_writable', reason: 'permission' },
      archive: { kind: 'archive', status: 'ready' },
    };
    expect(await ensureSetupStorages(db, adminId, ROOTS, noQueue)).toEqual(blocked);
    // 読み直すだけでは、確認をやり直さない
    expect(await ensureSetupStorages(db, adminId, ROOTS, noQueue)).toEqual(blocked);
    expect(await probeTasks()).toHaveLength(2);
    expect((await db.select().from(storages)).map((s) => s.kind)).toEqual(['archive']);
    // 持ち主を直したあとの「もう一度確認」
    expect(await ensureSetupStorages(db, adminId, ROOTS, noQueue, { retry: true })).toEqual({
      ring: { kind: 'ring', status: 'checking' },
      archive: { kind: 'archive', status: 'ready' },
    });
    expect(await probeTasks()).toHaveLength(3);
    await finishProbe('ring');
    expect((await ensureSetupStorages(db, adminId, ROOTS, noQueue)).ring.status).toBe('ready');
    expect((await db.select().from(storages)).map((s) => s.path).sort()).toEqual([
      '/srv/mirune/archive',
      '/srv/mirune/ring',
    ]);
  });

  it('保存先の自動の登録：録画サーバーに頼めない、確認が失敗したときは「確認できなかった」', async () => {
    const down = { enqueue: () => Promise.reject(new Error('down')) };
    expect(await ensureSetupStorages(db, adminId, ROOTS, down)).toEqual({
      ring: { kind: 'ring', status: 'failed' },
      archive: { kind: 'archive', status: 'failed' },
    });
    // やり直すと、もう一度頼む
    expect(await ensureSetupStorages(db, adminId, ROOTS, noQueue, { retry: true })).toEqual({
      ring: { kind: 'ring', status: 'checking' },
      archive: { kind: 'archive', status: 'checking' },
    });
    expect(await db.select().from(storages)).toHaveLength(0);
  });

  it('保存先の自動の登録：同時に2つの要求が来ても、確認を2重に頼まない', async () => {
    const enqueued: number[] = [];
    const deps = {
      enqueue: (taskId: number) => {
        enqueued.push(taskId);
        return Promise.resolve();
      },
    };
    await Promise.all([
      ensureSetupStorages(db, adminId, ROOTS, deps),
      ensureSetupStorages(db, adminId, ROOTS, deps),
    ]);
    expect(await probeTasks()).toHaveLength(2);
    expect(enqueued).toHaveLength(2);
  });

  it('保存先の自動の登録：前のバージョンの手順で登録した保存先があれば、そのまま使う', async () => {
    const ringTask = await probedTask('ring', '/srv/mirune/ring/main');
    await addStorage(db, { kind: 'ring', path: '/srv/mirune/ring/main', taskId: ringTask });
    const archiveTask = await probedTask('archive', '/srv/mirune/archive/main');
    await addStorage(db, {
      kind: 'archive',
      path: '/srv/mirune/archive/main',
      taskId: archiveTask,
    });
    expect(await ensureSetupStorages(db, adminId, ROOTS, noQueue)).toEqual({
      ring: { kind: 'ring', status: 'ready' },
      archive: { kind: 'archive', status: 'ready' },
    });
    expect(await db.select().from(storages)).toHaveLength(2);
  });

  it('前の並び（8手順）で途中だった進み具合は、今の番号で続きから出る', async () => {
    await db
      .insert(settings)
      .values({
        key: 'setup.wizard',
        value: {
          status: 'in_progress',
          step: 6,
          reached: 6,
          completedAt: null,
          assumedFromExisting: false,
          draft: {
            defaults: { ringDays: 2, quality: 'standard', retentionDays: 14 },
            channels: {},
            scanBsCs: true,
            scanTaskId: null,
          },
        },
      })
      .onConflictDoUpdate({ target: settings.key, set: { value: sql`excluded.value` } });
    // 前の手順6（変換）は、今の手順5
    expect(await loadSetupGate(db)).toEqual({ kind: 'setup', step: 5 });
    const state = await readSetupState(db);
    expect(state).toMatchObject({ step: 5, reached: 5 });
    expect(state.draft.keepHoursMode).toBe('all');
    // 進めると、今の並びの印を付けて保存する
    expect(await saveStep(db, 6)).toMatchObject({ layout: 2, step: 6, reached: 6 });
    expect(await readSetupState(db)).toMatchObject({ step: 6, reached: 6 });
  });

  it('マシンの名前の変更と削除、ネットワーク越しのマシンのURL', async () => {
    const remote = await createHost(db, {
      kind: 'mirakurun',
      displayName: null,
      baseUrl: 'http://tuner-pc.local:40772/',
    });
    if (!remote.ok) throw new Error(remote.error);
    let [row] = await db.select().from(tunerHosts).where(eq(tunerHosts.id, remote.id));
    expect(row?.name).toBe('tuner-pc-local');
    expect(row?.baseUrl).toBe('http://tuner-pc.local:40772');
    expect(await createHost(db, { kind: 'mirakc', displayName: null, baseUrl: null })).toEqual({
      ok: false,
      error: 'url_required',
    });
    await updateHost(db, remote.id, { displayName: ' チューナーPC ' });
    [row] = await db.select().from(tunerHosts).where(eq(tunerHosts.id, remote.id));
    expect(row?.displayName).toBe('チューナーPC');
    await replaceTuners(db, remote.id, {
      preset: null,
      tuners: [{ name: 'tuner0', band: 'gr', role: 'timeshift', command: null, remoteIndex: 0 }],
    });
    expect(await db.select().from(tuners)).toHaveLength(1);
    expect(await deleteHost(db, remote.id)).toEqual({ ok: true, id: remote.id });
    expect(await db.select().from(tuners)).toHaveLength(0);
    expect(await db.select().from(tunerHosts)).toHaveLength(0);
  });

  it('チューナーの一覧の検査：名前の重なり、受信コマンドの欠け', async () => {
    const host = await createHost(db, { kind: 'local', displayName: null, baseUrl: null });
    if (!host.ok) throw new Error(host.error);
    const result = await replaceTuners(db, host.id, {
      preset: null,
      tuners: [
        { name: 't1', band: 'gr', role: 'timeshift', command: 'recdvb --dev 1', remoteIndex: null },
        {
          name: 't1',
          band: 'gr',
          role: 'timeshift',
          command: 'mirune-tune /dev/dvb/adapter2/frontend0 {{{channel_type}}} {{{channel}}}',
          remoteIndex: null,
        },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('通ってしまった');
    expect(result.issues).toEqual(['t1：受信コマンドが正しくない', 't1：名前が重なっている']);
    expect(await db.select().from(tuners)).toHaveLength(0);
  });
});

describe('受信コマンドの手入力の制限（docs/design/tuner-command.md）', () => {
  const tuner = (command: string) => ({
    name: 't1',
    band: 'gr' as const,
    role: 'timeshift' as const,
    command,
    remoteIndex: null,
  });
  const PRESET = 'mirune-tune /dev/dvb/adapter1/frontend0 {{{channel_type}}} {{{channel}}}';
  const CUSTOM = 'my-recorder --ch {{{channel}}} --opt x';
  const localHost = async () => {
    const host = await createHost(db, { kind: 'local', displayName: null, baseUrl: null });
    if (!host.ok) throw new Error(host.error);
    return host.id;
  };
  it('既定では、機種の型どおりのコマンドだけ通り、手動で書いたコマンドは断る', async () => {
    const id = await localHost();
    const refused = await replaceTuners(db, id, { preset: null, tuners: [tuner(CUSTOM)] });
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error('通ってしまった');
    expect(refused.issues).toHaveLength(1);
    expect(refused.issues[0]).toContain('検出したチューナーのもののみ');
    expect(await db.select().from(tuners)).toHaveLength(0);

    const accepted = await replaceTuners(db, id, { preset: 'gr-dvb', tuners: [tuner(PRESET)] });
    expect(accepted.ok).toBe(true);
  });

  it('許可（管理コマンド）すると手入力を通す', async () => {
    const id = await localHost();
    await writeSetting(db, 'tuner.custom_command', true);
    expect((await replaceTuners(db, id, { preset: null, tuners: [tuner(CUSTOM)] })).ok).toBe(true);
  });

  it('インストーラーの許可（.envの値）でも通る', async () => {
    expect(await loadCustomCommandPolicy(db, 'yes')).toEqual({
      allowed: true,
      source: 'installer',
    });
    expect(await loadCustomCommandPolicy(db, '')).toEqual({ allowed: false, source: null });
  });

  it('許可していなくても、いま保存してあるコマンドは保存し直せる（許可する前に入れた設定）', async () => {
    const id = await localHost();
    await writeSetting(db, 'tuner.custom_command', true);
    await replaceTuners(db, id, { preset: null, tuners: [tuner(CUSTOM)] });
    await writeSetting(db, 'tuner.custom_command', false);

    const same = await replaceTuners(db, id, {
      preset: null,
      tuners: [{ ...tuner(CUSTOM), role: 'reserve' as const }],
    });
    expect(same.ok).toBe(true);
    const changed = await replaceTuners(db, id, {
      preset: null,
      tuners: [tuner(`${CUSTOM} --more`)],
    });
    expect(changed.ok).toBe(false);
  });
});

describe('初期化（reset）のあとのDBから全録を始める', () => {
  it('完了した環境を初期化すると、ウィザードが手順1から出て、利用者はそのまま。同じ流れでもう一度全録を始められる', async () => {
    await completeSetupFlow();
    expect(await loadSetupGate(db)).toEqual({ kind: 'done' });
    const usersBefore = await db.select().from(users).orderBy(users.id);

    // 初期化（管理コマンドreset dbと同じ関数）
    await resetDatabase(db);

    // 利用者の表は残る
    expect(await db.select().from(users).orderBy(users.id)).toEqual(usersBefore);
    const gate = await loadSetupGate(db);
    expect(gate).toEqual({ kind: 'setup', step: 1 });
    expect(decideSetupView({ gate })).toBe('wizard');
    expect(await readSetupState(db)).toMatchObject({ status: 'not_started', step: 1, reached: 1 });
    expect(await db.select().from(channels)).toEqual([]);
    expect(await db.select().from(storages)).toEqual([]);
    expect(await db.select().from(tunerHosts)).toEqual([]);
    expect(await readSetting(db, 'deployment.pattern')).toBeNull();

    // 空のDBと同じ流れで、もう一度全録を始められる
    await completeSetupFlow();
    expect(await loadSetupGate(db)).toEqual({ kind: 'done' });
  });
});

describe('設定済みの環境（管理コマンドで全録を始めたDB）', () => {
  it('完了の印がなくてもウィザードは出ず、印が付く', async () => {
    const [ring] = await db
      .insert(storages)
      .values({ name: 'ring-server1', kind: 'ring', path: '/srv/mirune/ring/server1' })
      .returning();
    const [host] = await db.insert(tunerHosts).values({ name: 'local', kind: 'local' }).returning();
    if (ring === undefined || host === undefined) throw new Error('準備');
    await db.insert(tuners).values({
      hostId: host.id,
      name: 'pt3-t1',
      band: 'gr',
      role: 'timeshift',
      command: 'mirune-tune /dev/dvb/adapter1/frontend0 {{{channel_type}}} {{{channel}}}',
    });
    await importServices(db, services, ring.id);
    await db
      .update(channels)
      .set({ timeshiftEnabled: true })
      .where(eq(channels.mirakcServiceId, 3273801040));

    expect(await loadSetupGate(db)).toEqual({ kind: 'done' });
    const state = await readSetupState(db);
    expect(state).toMatchObject({ status: 'completed', assumedFromExisting: true });
    expect(state.completedAt).not.toBeNull();
    // 2回目からは局の表を見ずにdone
    expect(await loadSetupGate(db)).toEqual({ kind: 'done' });
  });

  it('マイグレーションの印（SQL）と同じ形を読める', async () => {
    await db
      .insert(settings)
      .values({
        key: 'setup.wizard',
        value: {
          status: 'completed',
          step: 8,
          reached: 8,
          completedAt: '2026-11-08T05:00:00.000Z',
          assumedFromExisting: true,
          draft: {
            defaults: { ringDays: 2, quality: 'standard', retentionDays: 14 },
            channels: {},
            scanBsCs: true,
            scanTaskId: null,
          },
        },
      })
      .onConflictDoUpdate({ target: settings.key, set: { value: sql`excluded.value` } });
    // 前の並びの完了の印（手順8）は、完了のまま読める
    expect(await readSetupState(db)).toMatchObject({ status: 'completed', step: 7, reached: 7 });
    expect(await loadSetupGate(db)).toEqual({ kind: 'done' });
  });
});
