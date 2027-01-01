import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  configRevisions,
  createDb,
  runMigrations,
  seed,
  settings,
  storages,
  tunerHosts,
  tuners,
  writeSetting,
} from '@mirune/shared/db';
import { loadRecordingSettings } from './settings-recording';
import {
  type MachineSave,
  machineSaveSchema,
  renameStorage,
  saveMachineChange,
  tidyIssues,
} from './settings-machines';
import { createHost, updateHost } from './setup';
import { storageLabels } from './storage-label';
import { type TestService, startTestPostgres, ensureTestViewer } from '@mirune/shared/testing';

/*
 * 設定画面「マシンとチューナー」からの変更を本物のPostgres（testcontainers）で確かめる：チューナーの一覧の置き換えと
 * マシンの削除は、台数が足りなくなる・設定を作れなくなる変更を1行も保存せず、mirakcの設定が変わるときだけ版を作る。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let adminId: number;
let localHostId: number;
let ntvId: number;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 8 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  adminId = (await ensureTestViewer(db)).id;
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
  // 用途は手動を既定にする（自動の試験は下の「用途が自動のとき」）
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
    .values({ name: 'local', kind: 'local', baseUrl: null })
    .returning();
  if (ring === undefined || host === undefined) throw new Error('準備に失敗した');
  localHostId = host.id;
  await db.insert(tuners).values([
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
  ]);
  const [ntv] = await db
    .insert(channels)
    .values({
      networkId: 32738,
      serviceId: 1040,
      mirakcServiceId: 3273801040,
      name: '日テレ１',
      type: 'GR',
      channel: '25',
      transportGroup: 'GR25',
      remoteControlKeyId: 4,
      sortOrder: 1,
      timeshiftEnabled: true,
      ringStorageId: ring.id,
    })
    .returning();
  ntvId = ntv?.id ?? 0;
});

function recorder() {
  const enqueued: { revisionId: number; scheduledAt: Date }[] = [];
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

const now = new Date('2026-11-08T03:00:00Z'); // 12:00 JST

/** ネットワーク越しのマシンを登録し、チューナーを1台持たせるための変更 */
async function addRemoteHost(): Promise<number> {
  const created = await createHost(db, {
    kind: 'mirakurun',
    displayName: 'チューナーPC',
    baseUrl: 'http://192.0.2.10:40772',
  });
  if (!created.ok) throw new Error('マシンを登録できなかった');
  return created.id;
}

const replace = (
  hostId: number,
  list: { name: string; role: 'timeshift' | 'reserve' | 'unused' }[],
  extra: Partial<MachineSave> = {},
): MachineSave => ({
  change: {
    type: 'replace_tuners',
    hostId,
    preset: null,
    tuners: list.map((t, index) => ({
      name: t.name,
      band: 'gr' as const,
      role: t.role,
      command: null,
      remoteIndex: index,
    })),
  },
  applyMode: 'now',
  ...extra,
});

const tunerNames = async (hostId: number) =>
  (await db.select().from(tuners).where(eq(tuners.hostId, hostId)).orderBy(tuners.sortOrder)).map(
    (t) => [t.name, t.role],
  );

describe('チューナーの一覧の置き換え', () => {
  it('「使わない」で追加するだけならmirakcの設定は変わらず、版はできない', async () => {
    const remote = await addRemoteHost();
    const rec = recorder();
    const result = await saveMachineChange(
      db,
      adminId,
      replace(remote, [
        { name: 'q3-t1', role: 'unused' },
        { name: 'q3-t2', role: 'unused' },
      ]),
      { ...rec.deps, now: () => now },
    );
    expect(result).toMatchObject({ ok: true, changes: false, restartsTimeshift: false });
    expect(await tunerNames(remote)).toEqual([
      ['q3-t1', 'unused'],
      ['q3-t2', 'unused'],
    ]);
    expect(await db.select().from(configRevisions)).toHaveLength(0);
    expect(rec.enqueued).toEqual([]);
  });

  it('全録用や予約・視聴用で追加すると、版ができて反映が積まれる（今すぐ／メンテナンス時刻）', async () => {
    const remote = await addRemoteHost();
    const rec = recorder();
    const result = await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }], { applyMode: 'maintenance' }),
      { ...rec.deps, now: () => now },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.changes).toBe(true);
    expect(result.restartsTimeshift).toBe(true);
    // 日本時間の次の04:00（= 19:00 UTC）
    expect(result.scheduledAt?.toISOString()).toBe('2026-11-08T19:00:00.000Z');
    const revisions = await db.select().from(configRevisions);
    expect(revisions.map((r) => [r.target, r.status, r.applyMode])).toEqual([
      ['mirakc_a', 'pending', 'maintenance'],
    ]);
    expect(revisions[0]?.yaml).toContain('q3-t1');
    expect(rec.enqueued.map((e) => e.revisionId)).toEqual(revisions.map((r) => r.id));
  });

  it('「今すぐ」で保存すると、この保存で変わらない対象の反映待ちも今すぐ反映する', async () => {
    const remote = await addRemoteHost();
    const rec = recorder();
    const deps = { ...rec.deps, now: () => now };
    // 全録用にしてメンテナンス時刻で保存し、反映の前に「使わない」へ戻す（中身は元に戻るが、反映待ちが残る）
    await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }], { applyMode: 'maintenance' }),
      deps,
    );
    await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'unused' }], { applyMode: 'maintenance' }),
      deps,
    );
    const waiting = await db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.status, 'pending'));
    expect(waiting.map((r) => [r.target, r.applyMode])).toEqual([['mirakc_a', 'maintenance']]);

    // 同じ一覧を「今すぐ」で保存し直す：確認の文のためdryRunでも、反映すること・全録が途切れることを返す
    const dry = await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'unused' }], { dryRun: true }),
      deps,
    );
    expect(dry).toMatchObject({ ok: true, changes: true, restartsTimeshift: true });
    const result = await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'unused' }]),
      deps,
    );
    expect(result).toMatchObject({ ok: true, changes: true, scheduledAt: now });
    const rows = await db.select().from(configRevisions).orderBy(configRevisions.id);
    const last = rows.at(-1);
    expect(last).toMatchObject({ status: 'pending', applyMode: 'now', yaml: waiting[0]?.yaml });
    expect(rows.filter((r) => r.status === 'pending')).toHaveLength(1);
    expect(rec.cancelled).toContain(waiting[0]?.id);
    expect(rec.enqueued.at(-1)).toEqual({ revisionId: last?.id, scheduledAt: now });
  });

  it('「メンテナンス時刻」で変わらない保存をしても、反映待ちはそのまま', async () => {
    const remote = await addRemoteHost();
    const rec = recorder();
    const deps = { ...rec.deps, now: () => now };
    await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }], { applyMode: 'maintenance' }),
      deps,
    );
    const result = await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }], { applyMode: 'maintenance' }),
      deps,
    );
    expect(result).toMatchObject({ ok: true, changes: false });
    const rows = await db.select().from(configRevisions);
    expect(rows.map((r) => r.status)).toEqual(['pending']);
  });

  it('dryRunは何も保存せず、警告と「全録が途切れるか」だけを返す', async () => {
    const remote = await addRemoteHost();
    const rec = recorder();
    const result = await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }], { dryRun: true }),
      { ...rec.deps, now: () => now },
    );
    expect(result).toMatchObject({
      ok: true,
      dryRun: true,
      changes: true,
      restartsTimeshift: true,
    });
    expect(await tunerNames(remote)).toEqual([]);
    expect(await db.select().from(configRevisions)).toHaveLength(0);
    expect(rec.enqueued).toEqual([]);
  });

  it('受信の設定が正しくない・名前が重なる一覧は、1行も保存しない', async () => {
    const rec = recorder();
    const bad = await saveMachineChange(
      db,
      adminId,
      {
        change: {
          type: 'replace_tuners',
          hostId: localHostId,
          preset: null,
          tuners: [
            {
              name: 'pt3-t1',
              band: 'gr',
              role: 'timeshift',
              command: 'recdvb 1',
              remoteIndex: null,
            },
            { name: 'pt3-t1', band: 'gr', role: 'reserve', command: '', remoteIndex: null },
          ],
        },
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.issues.join('\n')).toMatch(/名前が重なっている/);
    expect(await tunerNames(localHostId)).toEqual([
      ['pt3-t1', 'timeshift'],
      ['pt3-t3', 'reserve'],
    ]);
  });

  it('手動で書いた受信コマンドは、許可していなければ保存しない（型どおりのコマンドは保存できる）', async () => {
    const rec = recorder();
    const change = (command: string) => ({
      change: {
        type: 'replace_tuners' as const,
        hostId: localHostId,
        preset: null,
        tuners: [
          {
            name: 'pt3-t1',
            band: 'gr' as const,
            role: 'timeshift' as const,
            command,
            remoteIndex: null,
          },
          {
            name: 'pt3-t3',
            band: 'gr' as const,
            role: 'reserve' as const,
            command: 'mirune-tune /dev/dvb/adapter3/frontend0 {{{channel_type}}} {{{channel}}}',
            remoteIndex: null,
          },
        ],
      },
      applyMode: 'now' as const,
    });
    const refused = await saveMachineChange(
      db,
      adminId,
      change('my-recorder {{{channel}}} --opt x'),
      rec.deps,
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.issues.join('\n')).toMatch(/検出したチューナーのもののみ/);
    expect(rec.enqueued).toEqual([]);

    const accepted = await saveMachineChange(
      db,
      adminId,
      change('mirune-tune /dev/dvb/adapter1/frontend0 {{{channel_type}}} {{{channel}}}'),
      rec.deps,
    );
    expect(accepted.ok).toBe(true);
  });

  it('全録に要るチューナーを外して足りなくなる変更は保存しない', async () => {
    const rec = recorder();
    const result = await saveMachineChange(
      db,
      adminId,
      {
        change: {
          type: 'replace_tuners',
          hostId: localHostId,
          preset: null,
          tuners: [
            {
              name: 'pt3-t3',
              band: 'gr',
              role: 'reserve',
              command: 'mirune-tune /dev/pt3video0 {{{channel_type}}} {{{channel}}}',
              remoteIndex: null,
            },
          ],
        },
        applyMode: 'now',
      },
      rec.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.join('\n')).toMatch(/全録用のチューナー/);
    expect(await tunerNames(localHostId)).toEqual([
      ['pt3-t1', 'timeshift'],
      ['pt3-t3', 'reserve'],
    ]);
    expect(await db.select().from(configRevisions)).toHaveLength(0);
  });

  it('前から足りない構成でも、足りなさを増やさない変更（使わないチューナーの追加）は保存できる', async () => {
    // 全録の局を増やして、いまの台数では足りない状態にしておく
    const [ring] = await db.select().from(storages).where(eq(storages.kind, 'ring'));
    await db.insert(channels).values({
      networkId: 32742,
      serviceId: 1064,
      mirakcServiceId: 3274201064,
      name: 'テレビ朝日',
      type: 'GR',
      channel: '24',
      transportGroup: 'GR24',
      sortOrder: 2,
      timeshiftEnabled: true,
      ringStorageId: ring?.id ?? null,
    });
    const remote = await addRemoteHost();
    const unusedOnly = await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'unused' }]),
      recorder().deps,
    );
    expect(unusedOnly.ok).toBe(true);

    // 台数を直す変更も保存できる（全録用で追加すると足りるようになる）
    const fixed = await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }]),
      recorder().deps,
    );
    expect(fixed.ok).toBe(true);
    if (!fixed.ok) return;
    expect(fixed.changes).toBe(true);
  });

  it('知らないマシンはnot_found', async () => {
    const result = await saveMachineChange(db, adminId, replace(9999, []), recorder().deps);
    expect(result).toMatchObject({ ok: false, error: 'not_found' });
  });
});

describe('マシンの削除', () => {
  it('使っていないマシンは、設定を変えずに削除できる', async () => {
    const remote = await addRemoteHost();
    await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'unused' }]),
      recorder().deps,
    );
    const rec = recorder();
    const result = await saveMachineChange(
      db,
      adminId,
      { change: { type: 'delete_host', hostId: remote }, applyMode: 'now' },
      rec.deps,
    );
    expect(result).toMatchObject({ ok: true, changes: false });
    expect(await db.select().from(tunerHosts).where(eq(tunerHosts.id, remote))).toHaveLength(0);
    expect(await tunerNames(remote)).toEqual([]);
    expect(rec.enqueued).toEqual([]);
  });

  it('使っているマシンを削除すると、版ができる。残りのチューナーで足りるときのみ', async () => {
    const remote = await addRemoteHost();
    const added = await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }]),
      recorder().deps,
    );
    expect(added.ok).toBe(true);
    const rec = recorder();
    const result = await saveMachineChange(
      db,
      adminId,
      { change: { type: 'delete_host', hostId: remote }, applyMode: 'now' },
      { ...rec.deps, now: () => now },
    );
    expect(result).toMatchObject({ ok: true, changes: true, restartsTimeshift: true });
    expect(await db.select().from(tunerHosts).where(eq(tunerHosts.id, remote))).toHaveLength(0);
    // 版は2つ（追加、削除）。後の版が前のpendingを置き換える
    const revisions = await db.select().from(configRevisions).orderBy(configRevisions.id);
    expect(revisions.map((r) => r.status)).toEqual(['superseded', 'pending']);
    expect(rec.cancelled).toHaveLength(1);
  });

  it('全録に要るチューナーを持つマシンの削除は、何も削除せずに断る', async () => {
    const rec = recorder();
    const result = await saveMachineChange(
      db,
      adminId,
      { change: { type: 'delete_host', hostId: localHostId }, applyMode: 'now' },
      rec.deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.join('\n')).toMatch(/全録用のチューナー/);
    expect(await tunerNames(localHostId)).toEqual([
      ['pt3-t1', 'timeshift'],
      ['pt3-t3', 'reserve'],
    ]);
    expect(await db.select().from(configRevisions)).toHaveLength(0);
  });

  it('局が全録でなくても、最後のチューナーのマシンは削除できない（全録用が0台の設定は作れない）', async () => {
    await db.update(channels).set({ timeshiftEnabled: false }).where(eq(channels.id, ntvId));
    const result = await saveMachineChange(
      db,
      adminId,
      { change: { type: 'delete_host', hostId: localHostId }, applyMode: 'now' },
      recorder().deps,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.join('\n')).toMatch(/全録用のチューナーがない/);
  });
});

describe('用途が自動のとき', () => {
  const removeLocalTimeshiftTuner = (): MachineSave => ({
    change: {
      type: 'replace_tuners',
      hostId: localHostId,
      preset: null,
      tuners: [
        {
          name: 'pt3-t3',
          band: 'gr',
          role: 'reserve',
          command: 'mirune-tune /dev/pt3video0 {{{channel_type}}} {{{channel}}}',
          remoteIndex: null,
        },
      ],
    },
    applyMode: 'now',
  });

  it('全録に使っているチューナーを外しても、予約・視聴用の空きを全録用に上げて保存できる（手動なら断る）', async () => {
    const remote = await addRemoteHost();
    expect(
      (
        await saveMachineChange(
          db,
          adminId,
          replace(remote, [{ name: 'q3-t1', role: 'reserve' }]),
          recorder().deps,
        )
      ).ok,
    ).toBe(true);

    // 手動：全録用が足りないので断る
    const manual = await saveMachineChange(
      db,
      adminId,
      removeLocalTimeshiftTuner(),
      recorder().deps,
    );
    expect(manual.ok).toBe(false);

    // 自動：残った2台のうち1台を全録用に上げ、もう1台を予約・視聴用に残す
    await writeSetting(db, 'tuners.role_mode', 'auto');
    const auto = await saveMachineChange(db, adminId, removeLocalTimeshiftTuner(), recorder().deps);
    expect(auto.ok).toBe(true);
    const roles = (await db.select().from(tuners)).map((t) => t.role).sort();
    expect(roles).toEqual(['reserve', 'timeshift']);
  });

  it('決め直すと予約・視聴用が残らないときも、残った1台を全録用に上げて保存し、警告を返す', async () => {
    await writeSetting(db, 'tuners.role_mode', 'auto');
    const result = await saveMachineChange(
      db,
      adminId,
      removeLocalTimeshiftTuner(),
      recorder().deps,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings.map((w) => w.kind)).toContain('no_reserve_tuner');
    expect(await tunerNames(localHostId)).toEqual([['pt3-t3', 'timeshift']]);
  });
});

describe('ほかの録画に譲る', () => {
  const setYield = (hostId: number, yieldToOthers: boolean, extra: Partial<MachineSave> = {}) =>
    ({
      change: { type: 'set_yield', hostId, yieldToOthers },
      applyMode: 'now',
      ...extra,
    }) satisfies MachineSave;
  const flagOf = async (hostId: number) =>
    (await db.select().from(tunerHosts).where(eq(tunerHosts.id, hostId)))[0]?.yieldToOthers;
  const deps = () => ({ ...recorder().deps, now: () => now });

  it('既定はオフ。全録に使っていないマシンで切り替えてもmirakcの設定は変わらず、版はできない', async () => {
    const remote = await addRemoteHost();
    expect(await flagOf(remote)).toBe(false);
    await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'unused' }]),
      deps(),
    );
    const result = await saveMachineChange(db, adminId, setYield(remote, true), deps());
    expect(result).toMatchObject({ ok: true, changes: false, restartsTimeshift: false });
    expect(await flagOf(remote)).toBe(true);
    expect(await db.select().from(configRevisions)).toHaveLength(0);
    expect((await loadRecordingSettings(db)).hosts.find((h) => h.id === remote)).toMatchObject({
      yieldToOthers: true,
    });
  });

  it('全録に使っているマシンでは版ができ、受信コマンドの優先度が -1になる。戻すと0に戻る', async () => {
    const remote = await addRemoteHost();
    const rec = recorder();
    const d = { ...rec.deps, now: () => now };
    await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }]),
      d,
    );
    const before = await db.select().from(configRevisions);
    expect(before.at(-1)?.yaml).toContain("X-Mirakurun-Priority: 0'");
    expect(before.at(-1)?.yaml).not.toContain("X-Mirakurun-Priority: -1'");

    const on = await saveMachineChange(db, adminId, setYield(remote, true), d);
    expect(on).toMatchObject({ ok: true, changes: true, restartsTimeshift: true });
    const afterOn = await db.select().from(configRevisions);
    expect(afterOn.length).toBe(before.length + 1);
    expect(afterOn.at(-1)?.yaml).toContain("X-Mirakurun-Priority: -1'");

    // 同じ値の保存は何も変えない
    const same = await saveMachineChange(db, adminId, setYield(remote, true), d);
    expect(same).toMatchObject({ ok: true, changes: false });
    expect(await db.select().from(configRevisions)).toHaveLength(afterOn.length);

    const off = await saveMachineChange(db, adminId, setYield(remote, false), d);
    expect(off).toMatchObject({ ok: true, changes: true });
    const afterOff = await db.select().from(configRevisions);
    expect(afterOff.at(-1)?.yaml).toContain("X-Mirakurun-Priority: 0'");
    expect(await flagOf(remote)).toBe(false);
  });

  it('dryRunは何も保存せず、全録が途切れるかだけを返す', async () => {
    const remote = await addRemoteHost();
    const d = deps();
    await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }]),
      d,
    );
    const count = (await db.select().from(configRevisions)).length;
    const dry = await saveMachineChange(db, adminId, setYield(remote, true, { dryRun: true }), d);
    expect(dry).toMatchObject({ ok: true, dryRun: true, changes: true, restartsTimeshift: true });
    expect(await flagOf(remote)).toBe(false);
    expect(await db.select().from(configRevisions)).toHaveLength(count);
  });

  it('このマシン（録画サーバー）は譲る設定にできない。知らないマシンはnot_found', async () => {
    const result = await saveMachineChange(db, adminId, setYield(localHostId, true), deps());
    expect(result).toMatchObject({ ok: false, error: 'invalid' });
    expect(await flagOf(localHostId)).toBe(false);
    expect(await saveMachineChange(db, adminId, setYield(99999, true), deps())).toMatchObject({
      ok: false,
      error: 'not_found',
    });
  });

  it('初期設定の途中は、マシンの更新から直接切り替える（このマシンは断る）', async () => {
    const remote = await addRemoteHost();
    expect((await updateHost(db, remote, { yieldToOthers: true })).ok).toBe(true);
    expect(await flagOf(remote)).toBe(true);
    expect((await updateHost(db, remote, { displayName: '別の名前' })).ok).toBe(true);
    expect(await flagOf(remote)).toBe(true);
    expect(await updateHost(db, localHostId, { yieldToOthers: true })).toEqual({
      ok: false,
      error: 'yield_not_allowed',
    });
    expect(await flagOf(localHostId)).toBe(false);
  });
});

describe('復号する場所', () => {
  const setDecode = (hostId: number, decodeSetting: 'auto' | 'upstream' | 'server') =>
    ({
      change: { type: 'set_decode', hostId, decodeSetting },
      applyMode: 'now',
    }) satisfies MachineSave;
  const rowOf = async (hostId: number) =>
    (await db.select().from(tunerHosts).where(eq(tunerHosts.id, hostId)))[0];
  const deps = () => ({ ...recorder().deps, now: () => now });

  it('判定の結果がないまま、チューナーのあるマシンでの復号から「自動で判定する」へ変える保存は断る', async () => {
    const remote = await addRemoteHost();
    const d = deps();
    await saveMachineChange(
      db,
      adminId,
      replace(remote, [{ name: 'q3-t1', role: 'timeshift' }]),
      d,
    );
    expect(await saveMachineChange(db, adminId, setDecode(remote, 'upstream'), d)).toMatchObject({
      ok: true,
    });
    const count = (await db.select().from(configRevisions)).length;

    const result = await saveMachineChange(db, adminId, setDecode(remote, 'auto'), d);
    expect(result).toMatchObject({ ok: false, error: 'invalid' });
    if (result.ok) return;
    expect(result.issues.join('')).toContain('「チューナーを検出」');
    expect((await rowOf(remote))?.decodeSetting).toBe('upstream');
    // 全録の設定は作り直さない（録画サーバーでの復号に切り替わらない）
    expect(await db.select().from(configRevisions)).toHaveLength(count);
  });

  it('判定の結果があれば「自動で判定する」へ変えられ、判定の結果のとおりに復号する', async () => {
    const remote = await addRemoteHost();
    const d = deps();
    await saveMachineChange(db, adminId, setDecode(remote, 'upstream'), d);
    await db
      .update(tunerHosts)
      .set({ decodeDetected: 'upstream', decodeCheckedAt: now })
      .where(eq(tunerHosts.id, remote));
    expect(await saveMachineChange(db, adminId, setDecode(remote, 'auto'), d)).toMatchObject({
      ok: true,
    });
    expect((await rowOf(remote))?.decodeSetting).toBe('auto');
    expect((await loadRecordingSettings(db)).hosts.find((h) => h.id === remote)).toMatchObject({
      upstreamDecoded: true,
    });
  });
});

describe('名前', () => {
  it('マシンの名前を付ける・解除する。画面では付けた名前で呼ぶ', async () => {
    const remote = await addRemoteHost();
    expect((await updateHost(db, remote, { displayName: ' 居間のPC ' })).ok).toBe(true);
    let loaded = await loadRecordingSettings(db);
    expect(loaded.hosts.find((h) => h.id === remote)?.displayName).toBe('居間のPC');
    await updateHost(db, remote, { displayName: '' });
    loaded = await loadRecordingSettings(db);
    expect(loaded.hosts.find((h) => h.id === remote)?.displayName).toBeNull();
  });

  it('保存先の名前を付ける・解除する。画面の呼び方に使われ、内部の名前は変わらない', async () => {
    const [ring] = await db.select().from(storages).where(eq(storages.kind, 'ring'));
    expect(await renameStorage(db, ring!.id, ' 録画用HDD ')).toBe(true);
    let loaded = await loadRecordingSettings(db);
    expect(storageLabels(loaded.storages).get(ring!.id)).toBe('録画用HDD');
    expect(loaded.storages.find((s) => s.id === ring!.id)?.name).toBe('ring');
    expect(await renameStorage(db, ring!.id, '')).toBe(true);
    loaded = await loadRecordingSettings(db);
    expect(storageLabels(loaded.storages).get(ring!.id)).toBe('全録の録画先');
    expect(await renameStorage(db, 99999, 'x')).toBe(false);
  });
});

describe('APIの入力の形', () => {
  it('変更の種類と、反映のタイミングが必要', () => {
    expect(
      machineSaveSchema.safeParse({ change: { type: 'delete_host', hostId: 1 } }).success,
    ).toBe(false);
    expect(
      machineSaveSchema.safeParse({
        change: { type: 'delete_host', hostId: 1 },
        applyMode: 'maintenance',
      }).success,
    ).toBe(true);
    expect(
      machineSaveSchema.safeParse({ change: { type: 'drop' }, applyMode: 'now' }).success,
    ).toBe(false);
  });
});

describe('保存できない理由の整理', () => {
  it('台数の不足と同じ用途の「チューナーがない」は重ねない', () => {
    expect(
      tidyIssues([
        '全録用のチューナーが1台足りない（日テレ１）',
        '全録用のチューナーがない',
        '予約・視聴用のチューナーがない',
        '全録用のチューナーがない',
      ]),
    ).toEqual(['全録用のチューナーが1台足りない（日テレ１）', '予約・視聴用のチューナーがない']);
  });
});
