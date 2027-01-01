import { describe, expect, it } from 'vitest';
import { type PlanChannel, type PlanTuner, planTuners } from './tuner-plan';

const ch = (
  id: number,
  name: string,
  type: 'GR' | 'BS',
  group: string,
  timeshiftEnabled = true,
): PlanChannel => ({
  id,
  name,
  mirakcServiceId: 1000 + id,
  type,
  transportGroup: group,
  timeshiftEnabled,
});

const tuner = (id: number, band: PlanTuner['band'], role: PlanTuner['role']): PlanTuner => ({
  id,
  band,
  sortOrder: id,
  role,
});

describe('planTuners（台数の厳密な検証）', () => {
  it('同じ電波の局は1台にまとめ、専用を先に使って共用は溢れた分に回す', () => {
    const plan = planTuners({
      channels: [
        ch(1, 'NHK総合', 'GR', 'GR27'),
        ch(2, '日テレ', 'GR', 'GR25'),
        ch(3, 'BS朝日', 'BS', 'BSBS01_0'),
        ch(4, 'BS-TBS', 'BS', 'BSBS01_0'),
      ],
      tuners: [
        tuner(1, 'gr', 'timeshift'),
        tuner(2, 'any', 'timeshift'),
        tuner(3, 'bs_cs', 'timeshift'),
      ],
    });
    expect(plan.ok).toBe(true);
    expect(plan.needed).toEqual({ gr: 2, bsCs: 1 });
    expect(plan.assignment.assignments.map((a) => [a.transportGroup, a.tunerId])).toEqual([
      ['GR25', 1],
      ['GR27', 2],
      ['BSBS01_0', 3],
    ]);
    expect(plan.timeshiftSpare).toBe(0);
  });

  it('全録用が足りなければokにならず、足りない台数と局名を出す', () => {
    const plan = planTuners({
      channels: [
        ch(1, 'NHK総合', 'GR', 'GR27'),
        ch(2, '日テレ', 'GR', 'GR25'),
        ch(3, 'テレ朝', 'GR', 'GR24'),
      ],
      tuners: [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'reserve'), tuner(3, 'gr', 'unused')],
    });
    expect(plan.ok).toBe(false);
    // 割り当ては電波のまとまりの名前順（GR24 → GR25 → GR27）なので、足りないのは後ろの2つ
    expect(plan.issues).toEqual([
      { kind: 'timeshift_shortage', shortage: 2, channelNames: ['日テレ', 'NHK総合'] },
    ]);
    expect(plan.reserve.gr).toBe(1);
    expect(plan.unused).toBe(1);
  });

  it('BS・CS専用は地デジの不足を埋められない', () => {
    const plan = planTuners({
      channels: [ch(1, 'NHK総合', 'GR', 'GR27')],
      tuners: [tuner(1, 'bs_cs', 'timeshift')],
    });
    expect(plan.ok).toBe(false);
    expect(plan.issues[0]?.kind).toBe('timeshift_shortage');
  });

  it('全録しない局は数えない。余った全録用の台数を出す', () => {
    const plan = planTuners({
      channels: [ch(1, 'NHK総合', 'GR', 'GR27'), ch(2, 'テレ朝', 'GR', 'GR24', false)],
      tuners: [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'timeshift')],
    });
    expect(plan.ok).toBe(true);
    expect(plan.timeshiftSpare).toBe(1);
  });

  it('予約・視聴用に最低限残す台数を下回れば保存できない（共用は両方に数える）', () => {
    const short = planTuners({
      channels: [ch(1, 'NHK総合', 'GR', 'GR27')],
      tuners: [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'reserve')],
      minReserve: { gr: 1, bsCs: 1 },
    });
    expect(short.ok).toBe(false);
    expect(short.issues).toEqual([{ kind: 'reserve_shortage', shortage: 1, channelNames: [] }]);

    const enough = planTuners({
      channels: [ch(1, 'NHK総合', 'GR', 'GR27')],
      tuners: [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'reserve'), tuner(3, 'any', 'reserve')],
      minReserve: { gr: 1, bsCs: 1 },
    });
    expect(enough.ok).toBe(true);
  });

  it('全録する局がなければ何も要らない', () => {
    const plan = planTuners({ channels: [], tuners: [tuner(1, 'gr', 'unused')] });
    expect(plan.ok).toBe(true);
    expect(plan.needed).toEqual({ gr: 0, bsCs: 0 });
    expect(plan.unused).toBe(1);
  });
});
