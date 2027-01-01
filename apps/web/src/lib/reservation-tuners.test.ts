import { describe, expect, it } from 'vitest';
import {
  type TunerScheduleRow,
  buildTunerSchedule,
  reservationsHref,
  tunerBandsLabel,
} from './reservation-tuners';

const jst = (text: string): Date => new Date(`${text}:00+09:00`);
const day = '2026-11-14';
/** `'23:30'`は11/14、`'+0:30'`は翌日の0:30 */
const at = (hhmm: string): Date =>
  hhmm.startsWith('+')
    ? jst(`2026-11-15T${hhmm.slice(1).padStart(5, '0')}`)
    : jst(`2026-11-14T${hhmm.padStart(5, '0')}`);

const row = (
  id: number,
  start: string,
  end: string,
  over: Partial<TunerScheduleRow> = {},
): TunerScheduleRow => ({
  id,
  programId: 100 + id,
  programName: `番組${id}`,
  channelName: `局${id}`,
  startAt: at(start),
  endAt: at(end),
  status: 'scheduled',
  conflict: false,
  priority: 1,
  transportGroup: `BS${id}`,
  channelType: 'BS',
  ...over,
});

describe('buildTunerSchedule（チューナーごとの表）', () => {
  it('チューナーを列にし、録画できない見込みの予約は別の列。足りない時間をまとめる', () => {
    const schedule = buildTunerSchedule(
      day,
      [{ band: 'gr' }, { band: 'bs_cs' }],
      [
        row(1, '23:00', '+0:00'),
        row(2, '23:00', '+0:00', { conflict: true }),
        row(3, '23:30', '+0:30', { conflict: true }),
        row(4, '21:00', '22:00', { channelType: 'GR', transportGroup: 'GR1' }),
      ],
    );
    expect(schedule.columns.map((c) => [c.label, c.bands, c.items.map((i) => i.id)])).toEqual([
      ['チューナー1', '地デジ', [4]],
      ['チューナー2', 'BS・CS', [1]],
    ]);
    expect(schedule.missed.map((i) => [i.id, i.missedLane])).toEqual([
      [2, 0],
      [3, 1],
    ]);
    expect(schedule.missedLanes).toBe(2);
    // 23:00（日の始まり5時から1080分）〜0:30
    expect(schedule.short).toEqual([{ startMin: 1080, lengthMin: 90 }]);
    expect(schedule.columns[0]?.items[0]).toMatchObject({ startMin: 960, lengthMin: 60 });
  });

  it('日をまたぐ予約は、その日の中に切って置く', () => {
    const schedule = buildTunerSchedule(day, [{ band: 'bs_cs' }], [row(1, '04:00', '06:00')]);
    expect(schedule.columns[0]?.items[0]).toMatchObject({ startMin: 0, lengthMin: 60 });
    expect(schedule.short).toEqual([]);
  });
});

describe('言葉とURL', () => {
  it('受けられる放送の名前', () => {
    expect(tunerBandsLabel({ band: 'gr' })).toBe('地デジ');
    expect(tunerBandsLabel({ band: 'any' })).toBe('地デジ・BS・CS');
  });

  it('一覧は今のURL、チューナーごとはview=tuners（日を付けられる）', () => {
    expect(reservationsHref('list')).toBe('/reservations');
    expect(reservationsHref('tuners')).toBe('/reservations?view=tuners');
    expect(reservationsHref('tuners', day)).toBe('/reservations?view=tuners&day=2026-11-14');
    expect(reservationsHref('list', undefined, 7)).toBe('/reservations?program=7');
    expect(reservationsHref('tuners', day, 7)).toBe(
      '/reservations?view=tuners&day=2026-11-14&program=7',
    );
  });
});
