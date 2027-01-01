import { describe, expect, it } from 'vitest';
import {
  type PlanReservation,
  checkCandidate,
  planReservations,
  planTunerLanes,
} from './reservation-plan';

/** `t('10:30')` → その日の10:30 */
const t = (hhmm: string): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 10, 12, h ?? 0, m ?? 0));
};

const r = (
  id: number,
  start: string,
  end: string,
  over: Partial<PlanReservation> = {},
): PlanReservation => ({
  id,
  startAt: t(start),
  endAt: t(end),
  transportGroup: `GR${id}`,
  channelType: 'GR',
  priority: 1,
  ...over,
});

const gr1 = [{ band: 'gr' as const }];

describe('planReservations', () => {
  it('チューナー1本に重ならない予約は、どれも録れる', () => {
    expect(
      planReservations(gr1, [r(1, '10:00', '11:00'), r(2, '11:01', '12:00')]).conflicts,
    ).toEqual(new Set());
  });

  it('重なると、あとから始まるほうが録れない（15秒前の準備と2秒の余白を含む）', () => {
    expect(
      planReservations(gr1, [r(1, '10:00', '11:00'), r(2, '10:30', '11:30')]).conflicts,
    ).toEqual(new Set([2]));
    // 終わりと始まりがぴったりでも、準備の15秒と余白の2秒が重なる
    expect(
      planReservations(gr1, [r(1, '10:00', '11:00'), r(2, '11:00', '12:00')]).conflicts,
    ).toEqual(new Set([2]));
  });

  it('同じ電波の予約は1本で数える', () => {
    const plan = planReservations(gr1, [
      r(1, '10:00', '11:00', { transportGroup: 'GR27' }),
      r(2, '10:30', '11:30', { transportGroup: 'GR27' }),
    ]);
    expect(plan.conflicts).toEqual(new Set());
  });

  it('「優先」の予約は、先に始まっていたふつうの予約を奪う', () => {
    const plan = planReservations(gr1, [
      r(1, '10:00', '11:00'),
      r(2, '10:30', '11:30', { priority: 2 }),
    ]);
    expect(plan.conflicts).toEqual(new Set([1]));
  });

  it('どちらにも使えるチューナーは地デジとBS・CSの両方に数えるが、1本は1本', () => {
    const tuners = [{ band: 'gr' as const }, { band: 'any' as const }];
    const bs = (id: number, group: string) =>
      r(id, '10:00', '11:00', { channelType: 'BS', transportGroup: group });
    expect(planReservations(tuners, [r(1, '10:00', '11:00'), bs(2, 'BS15')]).conflicts).toEqual(
      new Set(),
    );
    expect(
      planReservations(tuners, [r(1, '10:00', '11:00'), bs(2, 'BS15'), bs(3, 'BS13')]).conflicts,
    ).toEqual(new Set([3]));
    // 地デジ専用のチューナーしかなければ、BSは録れない
    expect(planReservations(gr1, [bs(1, 'BS15')]).conflicts).toEqual(new Set([1]));
  });

  it('終わった予約のチューナーは空く', () => {
    const plan = planReservations(gr1, [
      r(1, '10:00', '11:00'),
      r(2, '11:01', '12:00'),
      r(3, '12:01', '13:00'),
    ]);
    expect(plan.conflicts).toEqual(new Set());
  });
});

describe('checkCandidate', () => {
  it('足す予約が録れないときは、重なる既存の予約を返す', () => {
    const check = checkCandidate(gr1, [r(1, '10:00', '11:00')], r(9, '10:30', '11:30'));
    expect(check).toEqual({ candidateFails: true, affected: [1] });
  });

  it('足す予約が優先で、ほかを失敗させるときは、そちらを返す', () => {
    const check = checkCandidate(
      gr1,
      [r(1, '10:00', '11:00')],
      r(9, '10:30', '11:30', { priority: 2 }),
    );
    expect(check).toEqual({ candidateFails: false, affected: [1] });
  });

  it('足りていれば何も返さない', () => {
    expect(checkCandidate(gr1, [r(1, '10:00', '11:00')], r(9, '12:00', '13:00'))).toEqual({
      candidateFails: false,
      affected: [],
    });
  });
});

describe('planTunerLanes（チューナーごとの列）', () => {
  it('開始の早い順に、空いていて受けられるチューナーへ。受けられる放送の少ないチューナーを先に使う', () => {
    const tuners = [{ band: 'any' as const }, { band: 'gr' as const }, { band: 'bs_cs' as const }];
    const list = [
      r(1, '10:00', '11:00'),
      r(2, '10:30', '11:30'),
      r(3, '10:00', '11:00', { channelType: 'BS', transportGroup: 'BS1' }),
    ];
    const lanes = planTunerLanes(tuners, list, planReservations(tuners, list).conflicts);
    // 地デジの1本目は地デジ専用（1）、2本目は共用（0）、BSはBS・CS専用（2）
    expect(lanes.tuner).toEqual(
      new Map([
        [1, 1],
        [3, 2],
        [2, 0],
      ]),
    );
    expect(lanes.missedLanes).toBe(0);
  });

  it('同じ電波の予約は、同じチューナーに置く', () => {
    const list = [r(1, '10:00', '11:00'), r(2, '10:30', '11:30', { transportGroup: 'GR1' })];
    const lanes = planTunerLanes(gr1, list, planReservations(gr1, list).conflicts);
    expect([...lanes.tuner.values()]).toEqual([0, 0]);
  });

  it('録画できない見込みの予約は、別の列に。重なるものは列の中で分ける', () => {
    const list = [r(1, '10:00', '12:00'), r(2, '10:30', '11:30'), r(3, '11:00', '12:00')];
    const conflicts = planReservations(gr1, list).conflicts;
    expect(conflicts).toEqual(new Set([2, 3]));
    const lanes = planTunerLanes(gr1, list, conflicts);
    expect(lanes.tuner).toEqual(new Map([[1, 0]]));
    expect(lanes.missed).toEqual(
      new Map([
        [2, 0],
        [3, 1],
      ]),
    );
    expect(lanes.missedLanes).toBe(2);
  });
});
