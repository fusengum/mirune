import { normalizeSeriesName } from '../domain/series';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres, ensureTestViewer } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrations } from './migrate';
import { regroupSeries } from './series';
import { channels, programs, reservationRules, series, seriesRules } from './schema';

/* 番組名の決まりを変えたあとの、シリーズのまとめ直し（docs/design/search.md §2.4.1） */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const NET = 32738;

let pg: TestService;
let handle: DatabaseHandle;
let channelId: number;
let userId: number;
let seq = 0;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrations(handle.db, migrationsFolder);
  const [channel] = await handle.db
    .insert(channels)
    .values({
      networkId: NET,
      serviceId: 1040,
      mirakcServiceId: NET * 100000 + 1040,
      name: 'テスト局',
      transportGroup: 'GR27',
      channel: '27',
      type: 'GR',
    })
    .returning({ id: channels.id });
  channelId = channel?.id ?? 0;
  userId = (await ensureTestViewer(handle.db)).id;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

/** 古い決まりで分かれたシリーズ（名前に副題が残っている）と、その番組を1本入れる */
async function addOldSeries(name: string, weekday: number, minute: number): Promise<number> {
  seq += 1;
  const [row] = await handle.db
    .insert(series)
    .values({
      key: `slot:${channelId}:${weekday}:${minute}:old${seq}`,
      name,
      channelId,
      basis: 'title_slot',
      normName: `old${seq}`,
      weekday,
      weekdays: 1 << weekday,
      slotMinute: minute,
    })
    .returning({ id: series.id });
  const id = row?.id ?? 0;
  const programId = NET * 10 ** 10 + 1040 * 10 ** 5 + seq;
  await handle.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId,
      eventId: seq,
      startAt: new Date(Date.UTC(2026, 10, 10 + seq, 3, 0)),
      endAt: new Date(Date.UTC(2026, 10, 10 + seq, 4, 0)),
      durationMs: 3_600_000,
      name,
      seriesId: id,
      seriesBasis: 'title_slot',
    });
  return id;
}

describe('regroupSeries', () => {
  it('副題で分かれたシリーズを1つにまとめ、番組・毎回残す・毎回予約を寄せる', async () => {
    const a = await addOldSeries(
      '昼めし旅【埼玉県熊谷市…２代目店主自慢の絶品まかない！…】',
      1,
      400,
    );
    const b = await addOldSeries('昼めし旅【老舗豆腐店の絶品とうふ飯＆…】', 2, 405);
    const c = await addOldSeries('昼めし旅〜テク満載！アイデアキノコ料理＆…', 3, 400);
    const far = await addOldSeries('昼めし旅【夜の特別編スペシャル】', 3, 900);
    // 毎回残すはbとcに、毎回予約はaとcに付いている
    await handle.db.insert(seriesRules).values([
      { seriesId: b, userId, alwaysKeep: true },
      { seriesId: c, userId, alwaysKeep: false },
    ]);
    await handle.db.insert(reservationRules).values([
      { kind: 'series', seriesId: a, enabled: false, priority: 1 },
      { kind: 'series', seriesId: c, enabled: true, priority: 2 },
    ]);

    const dry = await regroupSeries(handle.db, { dryRun: true });
    expect(dry.removed).toBe(2);
    expect(await handle.db.select().from(series)).toHaveLength(4);

    const result = await regroupSeries(handle.db);
    // --dry-runは本番と同じ数になる
    expect(dry).toEqual(result);
    expect(result).toMatchObject({
      removed: 2,
      programs: 2,
      keepRules: 1,
      reservationRules: 2,
      reservationRuleConflicts: 1,
    });
    const rows = await handle.db.select().from(series).orderBy(series.id);
    expect(rows.map((r) => [r.id, r.name])).toEqual([
      [a, '昼めし旅'],
      [far, '昼めし旅'],
    ]);
    expect(rows[0]).toMatchObject({ weekdays: 0b0001110, normName: '昼めし旅' });
    expect(rows[0]?.key).toBe(`slot:${channelId}:1:400:昼めし旅`);
    const progs = await handle.db.select({ seriesId: programs.seriesId }).from(programs);
    expect(progs.map((p) => p.seriesId).sort()).toEqual([a, a, a, far].sort());
    const keeps = await handle.db.select().from(seriesRules);
    expect(keeps).toMatchObject([{ seriesId: a, userId, alwaysKeep: true }]);
    // 有効な規則を残し、寄せ先に付け替える
    const rules = await handle.db.select().from(reservationRules);
    expect(rules).toMatchObject([{ seriesId: a, enabled: true, priority: 2 }]);

    // 2回目は何も変えない
    expect(await regroupSeries(handle.db)).toMatchObject({ removed: 0, renamed: 0 });
  });

  it('別の番組が混ざったシリーズを分け、毎回残す・毎回予約を分け先に写す。2回目は何も変えない', async () => {
    // 同じ時間帯で、頭に「韓◆」が付く別のドラマが1つのシリーズ「韓」に混ざっていた
    const mixed = await addOldSeries('韓◆ヘチ 王座への道＃２', 1, 1100);
    const addTo = async (seriesId: number, name: string, day: number) => {
      seq += 1;
      const id = NET * 10 ** 10 + 1040 * 10 ** 5 + seq;
      await handle.db
        .insert(programs)
        .overridingSystemValue()
        .values({
          id,
          mirakcProgramId: id,
          channelId,
          eventId: seq,
          startAt: new Date(Date.UTC(2026, 10, day, 10, 0)),
          endAt: new Date(Date.UTC(2026, 10, day, 11, 0)),
          durationMs: 3_600_000,
          name,
          seriesId,
          seriesBasis: 'title_slot',
        });
    };
    await addTo(mixed, '韓◆魔法のランプ―イケメン旅行記 #1', 11);
    await addTo(mixed, '韓◆魔法のランプ―イケメン旅行記 #2', 12);
    await handle.db.update(series).set({ name: '韓', normName: '韓' }).where(eq(series.id, mixed));
    await handle.db.insert(seriesRules).values({ seriesId: mixed, userId, alwaysKeep: true });
    const rule = await handle.db
      .insert(reservationRules)
      .values({ kind: 'series', seriesId: mixed, enabled: true, priority: 2, keepAfter: true })
      .returning({ id: reservationRules.id });
    // 分け先のひとつは、すでに無効な毎回予約を持つ（一意の索引に当たる）
    const dest = await addOldSeries('魔法のランプ―イケメン旅行記', 4, 840);
    await handle.db
      .update(series)
      .set({ normName: normalizeSeriesName('魔法のランプ―イケメン旅行記') })
      .where(eq(series.id, dest));
    await handle.db
      .update(programs)
      .set({ seriesId: dest })
      .where(eq(programs.name, '魔法のランプ―イケメン旅行記'));
    await handle.db
      .insert(reservationRules)
      .values({ kind: 'series', seriesId: dest, enabled: false });

    const before = await regroupSeries(handle.db, { dryRun: true });
    const result = await regroupSeries(handle.db);
    expect(before).toEqual(result);
    expect(result).toMatchObject({
      splitPrograms: 3,
      emptied: 1,
      copiedReservationRules: 1,
      reservationRuleConflicts: 1,
    });
    const rows = await handle.db
      .select({ name: series.name, id: series.id })
      .from(series)
      .where(eq(series.channelId, channelId));
    expect(rows.some((r) => r.id === mixed)).toBe(false);
    const heya = rows.find((r) => r.name === 'ヘチ 王座への道');
    expect(heya).toBeDefined();
    const lamp = await handle.db.select().from(programs).where(eq(programs.seriesId, dest));
    expect(lamp.length).toBeGreaterThanOrEqual(3);
    // ヘチには規則が写り、すでに規則があった分け先は、元が有効なので有効に直る
    const rules = await handle.db.select().from(reservationRules);
    const forHeya = rules.find((r) => r.seriesId === heya?.id);
    expect(forHeya).toMatchObject({ enabled: true, priority: 2, keepAfter: true });
    expect(rules.find((r) => r.seriesId === dest)).toMatchObject({ enabled: true, priority: 2 });
    expect(rules.some((r) => r.id === rule[0]?.id)).toBe(false);
    const keeps = await handle.db.select().from(seriesRules);
    expect(keeps.filter((k) => k.seriesId === heya?.id || k.seriesId === dest)).toHaveLength(2);

    // 2回目は何も変えない
    expect(await regroupSeries(handle.db)).toMatchObject({
      removed: 0,
      renamed: 0,
      splitPrograms: 0,
      copiedKeepRules: 0,
      copiedReservationRules: 0,
    });
  });

  it('eit_seriesは触らない', async () => {
    const [row] = await handle.db
      .insert(series)
      .values({
        key: `eit:${channelId}:9`,
        name: '連続ドラマ【特別編のお知らせ】',
        channelId,
        basis: 'eit_series',
      })
      .returning({ id: series.id });
    await regroupSeries(handle.db);
    const [after] = await handle.db
      .select()
      .from(series)
      .where(eq(series.id, row?.id ?? 0));
    expect(after?.name).toBe('連続ドラマ【特別編のお知らせ】');
  });
});
