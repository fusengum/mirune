import { describe, expect, it } from 'vitest';
import { DEFER_LEAD_MS } from '@mirune/shared/domain';
import { reservationsStartingAfter, withWarningCounts } from './warning-counts';

describe('withWarningCounts', () => {
  it('予約・視聴用が0台になる警告に予約の数、外す局の警告に未変換の番組の数を足し、ほかはそのまま', () => {
    const moved = { kind: 'tuner_moved', channelId: 3, channelName: '局C' } as const;
    expect(
      withWarningCounts(
        [
          { kind: 'no_reserve_tuner', guide: true },
          { kind: 'detached', channelId: 1, channelName: '局A' },
          { kind: 'detached', channelId: 2, channelName: '局B' },
          moved,
        ],
        {
          reservationStarts: ['2026-12-23T08:00:00.000Z', '2026-12-23T19:00:00.000Z'],
          unconverted: { 1: 4 },
        },
      ),
    ).toEqual([
      { kind: 'no_reserve_tuner', guide: true, reservations: 2 },
      { kind: 'detached', channelId: 1, channelName: '局A', unconverted: 4 },
      { kind: 'detached', channelId: 2, channelName: '局B', unconverted: 0 },
      moved,
    ]);
  });
});

describe('reservationsStartingAfter', () => {
  it('反映の時刻より後に始まる予約だけを数え、反映に重なる予約（反映が延びて録画される）は数えない', () => {
    const at = new Date('2026-12-23T19:00:00.000Z');
    const iso = (ms: number) => new Date(at.getTime() + ms).toISOString();
    const starts = [
      iso(-8 * 3_600_000), // 反映より前に始まる（録画中か終わっている）
      iso(DEFER_LEAD_MS), // 反映が延びるので録画される
      iso(DEFER_LEAD_MS + 1),
      iso(5 * 3_600_000),
    ];
    expect(reservationsStartingAfter(starts, at)).toBe(2);
    expect(reservationsStartingAfter([], at)).toBe(0);
  });
});
