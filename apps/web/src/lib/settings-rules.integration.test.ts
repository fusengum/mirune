import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  encodeProfiles,
  programs,
  qualityRules,
  runMigrations,
  seed,
} from '@mirune/shared/db';
import { type EncodeProfileInput, type RulesSave, rulesSaveSchema } from '@mirune/shared/domain';
import { loadEncodingSettings } from './settings-encoding';
import { createProfile, deleteProfile, resetProfile, updateProfile } from './settings-profiles';
import { loadRulesSettings, saveRulesSettings } from './settings-rules';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';

/*
 * 番組ごとのルールと変換の設定の保存を本物のPostgres（testcontainers）で確かめる：
 * 検証に通らなければ1行も書かない、並びが優先度になる、同梱の設定は削除できず既定に戻せる、など。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let nhk: number;
let ntv: number;
const DAY = 86_400_000;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await db.execute(
    sql`truncate table quality_rules, programs, channels, encode_profiles restart identity cascade`,
  );
  await seed(db);
  const rows = await db
    .insert(channels)
    .values([
      {
        networkId: 1,
        serviceId: 1,
        mirakcServiceId: 100001,
        name: '総合',
        type: 'GR',
        channel: '27',
        transportGroup: 'GR27',
        timeshiftEnabled: true,
      },
      {
        networkId: 2,
        serviceId: 2,
        mirakcServiceId: 200002,
        name: '日テレ',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
        timeshiftEnabled: true,
      },
      {
        networkId: 3,
        serviceId: 3,
        mirakcServiceId: 300003,
        name: 'BS 局',
        type: 'BS',
        channel: 'BS01',
        transportGroup: 'BS01',
        timeshiftEnabled: false,
      },
    ])
    .returning({ id: channels.id });
  nhk = rows[0]?.id ?? 0;
  ntv = rows[1]?.id ?? 0;
});

const rule = (overrides: Record<string, unknown> = {}): RulesSave['rules'][number] =>
  rulesSaveSchema.shape.rules.element.parse({
    enabled: true,
    matchKind: 'keyword',
    pattern: 'ガイア',
    channelId: null,
    quality: 'high',
    profileId: null,
    retentionDays: null,
    autoKeep: false,
    skipConvert: false,
    ...overrides,
  });
const save = (rules: RulesSave['rules'], channelDefaults: RulesSave['channelDefaults'] = []) =>
  saveRulesSettings(db, { rules, channelDefaults });
const profileInput = (overrides: Partial<EncodeProfileInput> = {}): EncodeProfileInput => ({
  name: '音楽',
  genreLv1: [4],
  fpsMode: 'cfr60',
  deinterlace: 'bwdif',
  qualityParams: { high: { qvbr: 30 }, standard: { qvbr: 34 }, long: { qvbr: 40 } },
  ...overrides,
});
const profileIdOf = async (name: string) => {
  const [row] = await db.select().from(encodeProfiles).where(eq(encodeProfiles.name, name));
  if (row === undefined) throw new Error(`変換の設定がない: ${name}`);
  return row.id;
};

describe('番組ごとのルールの保存', () => {
  it('ルールがなければ空で読める', async () => {
    const settings = await loadRulesSettings(db);
    expect(settings.rules).toEqual([]);
    expect(settings.matches).toEqual({});
    // 全録する局のみが選択肢に出る
    expect(settings.channels.map((c) => c.name)).toEqual(['総合', '日テレ']);
    expect(settings.profiles).toHaveLength(5);
  });

  it('並びが優先度（10刻み）になり、キーワードは前後の空白を除いて保存される', async () => {
    const result = await save([
      rule({ pattern: '  ガイア ' }),
      rule({ matchKind: 'genre', pattern: '7', quality: 'long' }),
    ]);
    expect(result).toEqual({ ok: true });
    const rows = await db.select().from(qualityRules).orderBy(qualityRules.priority);
    expect(rows.map((r) => [r.priority, r.matchKind, r.pattern])).toEqual([
      [10, 'keyword', 'ガイア'],
      [20, 'genre', '7'],
    ]);
  });

  it('idのあるものは更新、idのないものは追加、入力にないものは削除する', async () => {
    await save([rule({ pattern: 'A' }), rule({ pattern: 'B' }), rule({ pattern: 'C' })]);
    const [a, b, c] = (await loadRulesSettings(db)).rules;
    if (a === undefined || b === undefined || c === undefined) throw new Error('準備に失敗した');

    const result = await save([
      rule({ id: c.id, pattern: 'C', quality: 'standard' }),
      rule({ pattern: 'D' }),
      rule({ id: a.id, pattern: 'A2' }),
    ]);
    expect(result).toEqual({ ok: true });
    const rows = (await loadRulesSettings(db)).rules;
    expect(rows.map((r) => [r.pattern, r.quality])).toEqual([
      ['C', 'standard'],
      ['D', 'high'],
      ['A2', 'high'],
    ]);
    expect(rows.some((r) => r.id === b.id)).toBe(false);
    expect(rows[0]?.id).toBe(c.id);
  });

  it('存在しない局・変換の設定・ルールを指すときは、何も書かない', async () => {
    await save([rule({ pattern: 'A' })]);
    const before = await db.select().from(qualityRules);

    const badChannel = await save([rule({ pattern: 'X', channelId: 9999 })]);
    expect(badChannel.ok).toBe(false);
    const badProfile = await save([rule({ pattern: 'X', profileId: 9999 })]);
    expect(badProfile.ok).toBe(false);
    const badId = await save([rule({ id: 9999, pattern: 'X' })]);
    expect(badId.ok).toBe(false);
    const badDefault = await save([rule({ pattern: 'A' })], [{ id: nhk, defaultProfileId: 9999 }]);
    expect(badDefault.ok).toBe(false);

    const after = await db.select().from(qualityRules);
    expect(after.map((r) => r.pattern)).toEqual(before.map((r) => r.pattern));
    expect(after).toHaveLength(1);
    expect(
      (await db.select().from(channels).where(eq(channels.id, nhk)))[0]?.defaultProfileId,
    ).toBeNull();
  });

  it('局の既定の変換の設定を保存し、「ジャンルで決める」に戻せる', async () => {
    const anime = await profileIdOf('アニメ');
    await save([], [{ id: nhk, defaultProfileId: anime }]);
    expect((await loadRulesSettings(db)).channels.find((c) => c.id === nhk)?.defaultProfileId).toBe(
      anime,
    );
    await save([], [{ id: nhk, defaultProfileId: null }]);
    expect((await loadRulesSettings(db)).channels.find((c) => c.id === nhk)?.defaultProfileId).toBe(
      null,
    );
  });

  it('変換しないルールを保存して読み出せる。変換の設定の選択肢の1つなので、画質・変換の設定とは一緒に保存できない', async () => {
    const result = await save([rule({ pattern: 'ニュース', quality: null, skipConvert: true })]);
    expect(result).toMatchObject({ ok: true });
    expect((await loadRulesSettings(db)).rules).toMatchObject([
      { pattern: 'ニュース', quality: null, profileId: null, skipConvert: true },
    ]);
    expect(
      rulesSaveSchema.safeParse({
        rules: [
          {
            enabled: true,
            matchKind: 'keyword',
            pattern: 'ニュース',
            channelId: null,
            quality: 'high',
            profileId: null,
            retentionDays: null,
            autoKeep: false,
            skipConvert: true,
          },
        ],
        channelDefaults: [],
      }).success,
    ).toBe(false);
  });

  it('自動で残すを新しく付けた（または条件を変えた）ルールの作成時刻だけを今にする', async () => {
    const t0 = new Date('2026-11-01T00:00:00Z');
    await saveRulesSettings(
      db,
      {
        rules: [rule({ pattern: 'A' }), rule({ pattern: 'B', autoKeep: true })],
        channelDefaults: [],
      },
      t0,
    );
    const [a, b] = (await loadRulesSettings(db)).rules;
    if (a === undefined || b === undefined) throw new Error('準備に失敗した');
    const created = async (id: number) =>
      (await db.select().from(qualityRules).where(eq(qualityRules.id, id)))[0]?.createdAt;
    expect(await created(a.id)).toEqual(t0);

    const t1 = new Date(t0.getTime() + 2 * DAY);
    await saveRulesSettings(
      db,
      {
        rules: [
          rule({ id: a.id, pattern: 'A', autoKeep: true }), // 新しく自動で残すを付けた
          rule({ id: b.id, pattern: 'B', autoKeep: true, quality: 'standard' }), // 値だけ変えた
        ],
        channelDefaults: [],
      },
      t1,
    );
    expect(await created(a.id)).toEqual(t1);
    expect(await created(b.id)).toEqual(t0);

    const t2 = new Date(t0.getTime() + 3 * DAY);
    await saveRulesSettings(
      db,
      {
        rules: [
          rule({ id: a.id, pattern: 'A', autoKeep: true }),
          rule({ id: b.id, pattern: 'B2', autoKeep: true }), // 条件を変えた
        ],
        channelDefaults: [],
      },
      t2,
    );
    expect(await created(a.id)).toEqual(t1);
    expect(await created(b.id)).toEqual(t2);
  });

  it('直近7日に終わった全録の局の番組から、条件に当たる本数を数える（全角と半角は区別しない）', async () => {
    const now = new Date('2026-11-09T12:00:00Z');
    const program = (
      id: number,
      channelId: number,
      name: string,
      endAgoDays: number,
      genres: unknown = [],
    ) => ({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: id,
      startAt: new Date(now.getTime() - endAgoDays * DAY - 3_600_000),
      endAt: new Date(now.getTime() - endAgoDays * DAY),
      durationMs: 3_600_000,
      name,
      genres,
    });
    await db
      .insert(programs)
      .overridingSystemValue()
      .values([
        program(1, nhk, 'ガイアの夜明け', 1),
        program(2, ntv, 'ＮＨＫスペシャル', 2, [{ lv1: 8, lv2: 0 }]),
        program(3, nhk, 'ガイアの夜明け 再放送', 10), // 7 日より前
        program(4, nhk, 'アニメ劇場', 3, [{ lv1: 7, lv2: 0 }]),
      ]);
    await save([
      rule({ pattern: 'ガイア' }),
      rule({ pattern: 'nhk' }),
      rule({ matchKind: 'genre', pattern: '7' }),
      rule({ pattern: 'ガイア', channelId: ntv }),
    ]);
    const settings = await loadRulesSettings(db, now);
    const counts = settings.rules.map((r) => settings.matches[r.id]);
    expect(counts).toEqual([1, 1, 1, 0]);
  });
});

describe('変換の設定の追加・編集・削除', () => {
  it('追加すると最後の並びに置かれ、追加の指定は空になる。同じ名前は拒む', async () => {
    const created = await createProfile(db, profileInput({ name: ' 音楽 '.trim() }));
    expect(created.ok).toBe(true);
    const settings = await loadEncodingSettings(db);
    const added = settings.profiles.find((p) => p.name === '音楽');
    expect(added).toMatchObject({
      isBuiltin: false,
      sortOrder: 6,
      extraArgsCount: 0,
      genreLv1: [4],
    });
    expect(await createProfile(db, profileInput({ name: '音楽' }))).toEqual({
      ok: false,
      error: 'name_taken',
    });
  });

  it('更新で値を変える。追加の指定は変えない。同梱の名前は変えられない', async () => {
    const anime = await profileIdOf('アニメ');
    await db
      .update(encodeProfiles)
      .set({ extraArgs: ['--foo'] })
      .where(eq(encodeProfiles.id, anime));

    const updated = await updateProfile(
      db,
      anime,
      profileInput({
        name: 'アニメ',
        genreLv1: [7],
        fpsMode: 'vfr',
        deinterlace: 'bob',
        qualityParams: {
          high: { qvbr: 28 },
          standard: { qvbr: 33, scale: { width: 1280, height: 720 } },
          long: { qvbr: 38 },
        },
      }),
    );
    expect(updated).toEqual({ ok: true, id: anime });
    const row = (await loadEncodingSettings(db)).profiles.find((p) => p.id === anime);
    expect(row).toMatchObject({ deinterlace: 'bob', extraArgsCount: 1 });
    expect(row?.qualityParams.standard).toEqual({ qvbr: 33, scale: { width: 1280, height: 720 } });

    expect(await updateProfile(db, anime, profileInput({ name: 'アニメ 2' }))).toEqual({
      ok: false,
      error: 'builtin_name',
    });
    expect(await updateProfile(db, 9999, profileInput())).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('ほかに当てはまらない番組すべてを受ける設定がなくなる変更は拒む', async () => {
    const others = await profileIdOf('その他');
    const result = await updateProfile(db, others, profileInput({ name: 'その他', genreLv1: [3] }));
    expect(result).toEqual({ ok: false, error: 'no_catch_all' });
    // 追加した設定が受け皿を持てば、同梱のほうのジャンルを決めてもよい
    await createProfile(db, profileInput({ name: '受け皿', genreLv1: [] }));
    expect(
      (await updateProfile(db, others, profileInput({ name: 'その他', genreLv1: [3] }))).ok,
    ).toBe(true);
  });

  it('同梱の設定は削除できない。追加した設定は、使われていなければ削除できる', async () => {
    const anime = await profileIdOf('アニメ');
    expect(await deleteProfile(db, anime)).toEqual({ ok: false, error: 'builtin' });

    const created = await createProfile(db, profileInput());
    if (!created.ok) throw new Error('準備に失敗した');
    expect(await deleteProfile(db, created.id)).toEqual({ ok: true });
    expect(await deleteProfile(db, created.id)).toEqual({ ok: false, error: 'not_found' });
  });

  it('ルールや局の既定で使われている設定は削除できず、件数を返す', async () => {
    const created = await createProfile(db, profileInput());
    if (!created.ok) throw new Error('準備に失敗した');
    await save(
      [rule({ profileId: created.id }), rule({ pattern: 'B', profileId: created.id })],
      [{ id: nhk, defaultProfileId: created.id }],
    );
    expect(await deleteProfile(db, created.id)).toEqual({
      ok: false,
      error: 'in_use',
      rules: 2,
      channels: 1,
    });
    const used = (await loadEncodingSettings(db)).profiles.find((p) => p.id === created.id);
    expect(used?.usedBy).toEqual({ rules: 2, channels: 1 });

    await save([], [{ id: nhk, defaultProfileId: null }]);
    expect(await deleteProfile(db, created.id)).toEqual({ ok: true });
  });

  it('同梱の設定を既定に戻す（並び順と名前は変えない）。追加した設定は戻せない', async () => {
    const anime = await profileIdOf('アニメ');
    await updateProfile(
      db,
      anime,
      profileInput({ name: 'アニメ', genreLv1: [7, 3], fpsMode: 'cfr60', sortOrder: 9 }),
    );
    await db
      .update(encodeProfiles)
      .set({ extraArgs: ['--foo'] })
      .where(eq(encodeProfiles.id, anime));
    expect(await resetProfile(db, anime)).toEqual({ ok: true });
    const row = (await loadEncodingSettings(db)).profiles.find((p) => p.id === anime);
    expect(row).toMatchObject({
      name: 'アニメ',
      genreLv1: [7],
      fpsMode: 'vfr',
      deinterlace: 'bwdif',
      extraArgsCount: 0,
      sortOrder: 9,
    });
    expect(row?.qualityParams).toEqual({
      high: { qvbr: 32 },
      standard: { qvbr: 36 },
      long: { qvbr: 40 },
    });

    const created = await createProfile(db, profileInput());
    if (!created.ok) throw new Error('準備に失敗した');
    expect(await resetProfile(db, created.id)).toEqual({ ok: false, error: 'not_builtin' });
    expect(await resetProfile(db, 9999)).toEqual({ ok: false, error: 'not_found' });
  });
});
