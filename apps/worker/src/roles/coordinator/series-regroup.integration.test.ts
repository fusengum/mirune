import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifications, programs, readSetting, series, writeSetting } from '@mirune/shared/db';
import { SERIES_RULES_VERSION } from '@mirune/shared/domain';
import { type World, startWorld } from '../../testing/world';
import { ensureSeriesRules } from './series-regroup';

/* シリーズの決まりの版が変わったときの、1回だけの自動のまとめ直し（docs/design/search.md §2.4.1） */

let world: World;
let seq = 0;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
});

/** 古い決まりで分かれたシリーズ（名前に副題が残っている）と、その番組を1本入れる */
async function addOldSeries(name: string, weekday: number, normName?: string): Promise<void> {
  seq += 1;
  const [row] = await world.db
    .insert(series)
    .values({
      key: `slot:${world.channelId}:${weekday}:400:${normName ?? `old${seq}`}`,
      name,
      channelId: world.channelId,
      basis: 'title_slot',
      normName: normName ?? `old${seq}`,
      weekday,
      weekdays: 1 << weekday,
      slotMinute: 400,
    })
    .returning({ id: series.id });
  const programId = 900_000_000_000 + seq;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: world.channelId,
      eventId: seq,
      startAt: new Date(Date.UTC(2026, 10, 10 + seq, 3, 0)),
      endAt: new Date(Date.UTC(2026, 10, 10 + seq, 4, 0)),
      durationMs: 3_600_000,
      name,
      seriesId: row?.id ?? 0,
      seriesBasis: 'title_slot',
    });
}

const mark = () => readSetting(world.db, 'series.rules_version');

describe('ensureSeriesRules', () => {
  it('版が違えば1回流して印を付け、通知を1件出す。同じ版なら流さない', async () => {
    await addOldSeries('昼めし旅【埼玉県熊谷市…まかない！】', 1);
    await addOldSeries('昼めし旅〜アイデア料理＆…', 2);
    expect(await mark()).toBeNull();

    expect(await ensureSeriesRules(world.deps())).toBe('regrouped');
    expect(await mark()).toBe(SERIES_RULES_VERSION);
    expect(await world.db.select().from(series)).toHaveLength(1);
    const notes = await world.db.select().from(notifications);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ kind: 'series_regrouped', severity: 'info' });

    const run = vi.fn();
    expect(await ensureSeriesRules(world.deps(), run)).toBe('current');
    expect(run).not.toHaveBeenCalled();
  });

  it('失敗したら印を付けず、次にやり直す', async () => {
    await addOldSeries('昼めし旅【あ】', 1);
    const run = vi.fn().mockRejectedValue(new Error('落ちた'));
    expect(await ensureSeriesRules(world.deps(), run)).toBe('failed');
    expect(await mark()).toBeNull();
    expect(await world.db.select().from(notifications)).toHaveLength(0);

    expect(await ensureSeriesRules(world.deps())).toBe('regrouped');
    expect(await mark()).toBe(SERIES_RULES_VERSION);
  });

  it('変わるものがなければ、印だけ付けて通知は出さない', async () => {
    await addOldSeries('昼めし旅', 1, '昼めし旅');
    expect(await ensureSeriesRules(world.deps())).toBe('regrouped');
    expect(await mark()).toBe(SERIES_RULES_VERSION);
    expect(await world.db.select().from(notifications)).toHaveLength(0);
  });

  it('シリーズが空のMiruneは、流さず印だけ付ける', async () => {
    const run = vi.fn();
    expect(await ensureSeriesRules(world.deps(), run)).toBe('marked');
    expect(run).not.toHaveBeenCalled();
    expect(await mark()).toBe(SERIES_RULES_VERSION);
  });

  it('古い版の印があれば流し直す', async () => {
    await writeSetting(world.db, 'series.rules_version', SERIES_RULES_VERSION - 1);
    await addOldSeries('昼めし旅【あ】', 1);
    expect(await ensureSeriesRules(world.deps())).toBe('regrouped');
    expect(await mark()).toBe(SERIES_RULES_VERSION);
  });
});
