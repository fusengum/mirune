import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programs,
  reservationRules,
  reservations,
  runMigrations,
  seed,
  series,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';
import {
  createKeywordRule,
  deleteRule,
  disableSeriesRuleOfProgram,
  enableSeriesRule,
  findKeywordRule,
  listRules,
} from './reservation-rules';

/*
 * 毎回予約の規則（web側）を本物のPostgresで確かめる：シリーズの規則の付け外し、キーワードの規則の作成と探し直し、
 * 規則を消すとまだ始まっていない予約が取り消されること、一覧。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let bs: number;
const HOUR = 3_600_000;
let seq = 0;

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
    sql`truncate table reservation_rules, reservations, programs, series, channels, settings restart identity cascade`,
  );
  await seed(db);
  const [row] = await db
    .insert(channels)
    .values({
      networkId: 4,
      serviceId: 101,
      mirakcServiceId: 400101,
      name: 'ＢＳ',
      type: 'BS',
      channel: 'BS15_0',
      transportGroup: 'BS15',
      timeshiftEnabled: false,
    })
    .returning({ id: channels.id });
  bs = row?.id ?? 0;
});

async function addProgram(name: string, seriesId: number | null = null): Promise<number> {
  const n = ++seq;
  const id = 900_000_000_000 + n;
  const startAt = new Date(Date.now() + n * HOUR);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId: bs,
      eventId: n,
      startAt,
      endAt: new Date(startAt.getTime() + HOUR),
      durationMs: HOUR,
      name,
      seriesId,
      seriesBasis: seriesId === null ? null : 'eit_series',
    });
  return id;
}

describe('シリーズの規則', () => {
  it('番組から付け、同じシリーズは1つ。外すと規則が消え、まだ始まっていない予約が取り消される', async () => {
    const [serie] = await db
      .insert(series)
      .values({ key: 'eit:1', name: '海辺の家', channelId: bs, basis: 'eit_series' })
      .returning({ id: series.id });
    const p1 = await addProgram('海辺の家 第1話', serie?.id ?? null);
    const p2 = await addProgram('海辺の家 第2話', serie?.id ?? null);
    const on = await enableSeriesRule(db, p1);
    expect(on).toMatchObject({ status: 'on', seriesId: serie?.id, name: '海辺の家' });
    const again = await enableSeriesRule(db, p2);
    expect(again).toMatchObject({ status: 'on' });
    expect(await db.select().from(reservationRules)).toHaveLength(1);

    const ruleId = on.status === 'on' ? on.ruleId : 0;
    await db.insert(reservations).values([
      {
        programId: p1,
        channelId: bs,
        ruleId,
        mode: 'tuner',
        backend: 'mirakc',
        status: 'scheduled',
        startAt: new Date(Date.now() + HOUR),
        endAt: new Date(Date.now() + 2 * HOUR),
      },
      {
        programId: p2,
        channelId: bs,
        ruleId,
        mode: 'tuner',
        backend: 'mirakc',
        status: 'recording',
        startAt: new Date(Date.now() - HOUR),
        endAt: new Date(Date.now() + HOUR),
      },
    ]);
    const list = await listRules(db);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'series', label: '海辺の家', upcomingCount: 2 });

    expect(await disableSeriesRuleOfProgram(db, p1)).toEqual({ status: 'off' });
    expect(await db.select().from(reservationRules)).toHaveLength(0);
    const rows = await db.select().from(reservations).orderBy(reservations.id);
    expect(rows.map((r) => r.status)).toEqual(['cancelled', 'recording']);
    // 規則が消えても予約の履歴は残る（rule_idはnull）
    expect(rows.every((r) => r.ruleId === null)).toBe(true);
  });

  it('シリーズを判定できない番組には付けられない', async () => {
    const id = await addProgram('(番組名なし)');
    await db.update(programs).set({ seriesBasis: 'none' }).where(eq(programs.id, id));
    expect(await enableSeriesRule(db, id)).toEqual({ status: 'no_series' });
    expect(await enableSeriesRule(db, 1)).toEqual({ status: 'not_found' });
  });
});

describe('キーワードの規則', () => {
  it('検索語を正規化して作り、同じ条件は1つ。消せる', async () => {
    const created = await createKeywordRule(db, {
      keyword: ' 鉄道　紀行 ',
      channelId: bs,
      genreLv1: 8,
    });
    expect(created).toMatchObject({ status: 'created', keyword: '鉄道 紀行' });
    expect(
      await createKeywordRule(db, { keyword: '鉄道 紀行', channelId: bs, genreLv1: 8 }),
    ).toMatchObject({
      status: 'exists',
    });
    expect(
      await createKeywordRule(db, { keyword: '   ', channelId: null, genreLv1: null }),
    ).toEqual({
      status: 'empty',
    });
    expect(
      await findKeywordRule(db, { keyword: '鉄道 紀行', channelId: bs, genreLv1: 8 }),
    ).not.toBeNull();
    expect(
      await findKeywordRule(db, { keyword: '鉄道 紀行', channelId: null, genreLv1: 8 }),
    ).toBeNull();
    const [entry] = await listRules(db);
    expect(entry?.label).toBe('「鉄道 紀行」・ＢＳ・ドキュメンタリー・教養');
    const ruleId = created.status === 'created' ? created.ruleId : 0;
    expect(await deleteRule(db, ruleId)).toBe(true);
    expect(await deleteRule(db, ruleId)).toBe(false);
  });
});
