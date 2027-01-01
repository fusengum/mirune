import { describe, expect, it } from 'vitest';
import type { PlanChannel } from './tuner-plan';
import { type RoleTuner, addsGroup, decideTunerRoles } from './tuner-roles';

const ch = (
  id: number,
  group: string,
  type: 'GR' | 'BS' | 'CS' = 'GR',
  timeshiftEnabled = true,
): PlanChannel => ({
  id,
  name: `局${id}`,
  mirakcServiceId: 1000 + id,
  type,
  transportGroup: group,
  timeshiftEnabled,
});

const tuner = (
  id: number,
  band: RoleTuner['band'],
  role: RoleTuner['role'],
  extra: Partial<RoleTuner> = {},
): RoleTuner => ({ id, band, sortOrder: id, role, ...extra });

const roleOf = (result: ReturnType<typeof decideTunerRoles>, id: number) =>
  result.roles.find((r) => r.id === id)?.role;

describe('decideTunerRoles：決め方の6点', () => {
  it('1. 使わないチューナーには触れない', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'unused'), tuner(2, 'gr', 'reserve'), tuner(3, 'gr', 'reserve')],
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(roleOf(result, 1)).toBe('unused');
    expect(roleOf(result, 2)).toBe('timeshift');
    expect(roleOf(result, 3)).toBe('reserve');
  });

  it('2. 保存のときは、足りない分を全録用に上げるのみで、全録用を下げない', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'timeshift'), tuner(3, 'gr', 'reserve')],
      channels: [ch(1, 'GR27')],
      pinned: [{ transportGroup: 'GR27', tunerId: 1 }],
      reserveManaged: true,
    });
    expect(roleOf(result, 1)).toBe('timeshift');
    expect(roleOf(result, 2)).toBe('timeshift');
    expect(result.idle).toEqual([2]);
    expect(result.releasable).toEqual([2]);
    expect(result.changes).toEqual([]);
  });

  it('2. メンテナンス時刻の処理（settle）は、使っていない全録用を予約・視聴用へ戻す', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'timeshift'), tuner(3, 'gr', 'reserve')],
      channels: [ch(1, 'GR27')],
      pinned: [{ transportGroup: 'GR27', tunerId: 1 }],
      reserveManaged: true,
      settle: true,
    });
    expect(roleOf(result, 2)).toBe('reserve');
    expect(result.changes).toEqual([{ id: 2, from: 'timeshift', to: 'reserve' }]);
    expect(result.idle).toEqual([]);
  });

  it('3. 予約・視聴をMiruneで行わない構成は、使っていないチューナーを全録用のまま空ける', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'reserve'), tuner(3, 'gr', 'timeshift')],
      channels: [ch(1, 'GR27')],
      reserveManaged: false,
      settle: true,
    });
    expect(result.roles.map((r) => r.role)).toEqual(['timeshift', 'timeshift', 'timeshift']);
    expect(result.idle).toEqual([2, 3]);
    expect(result.releasable).toEqual([]);
    expect(result.keep).toBe(0);
    expect(result.overKeep).toBe(false);
  });

  it('4. 予約・視聴もMiruneで行う構成は1台残す（台数−1まで）', () => {
    const tuners = [
      tuner(1, 'gr', 'reserve'),
      tuner(2, 'gr', 'reserve'),
      tuner(3, 'gr', 'reserve'),
    ];
    const two = decideTunerRoles({
      tuners,
      channels: [ch(1, 'GR27'), ch(2, 'GR25')],
      reserveManaged: true,
    });
    expect(two.capacity).toBe(2);
    expect(two.remaining).toBe(0);
    expect(two.overKeep).toBe(false);
    const three = decideTunerRoles({
      tuners,
      channels: [ch(1, 'GR27'), ch(2, 'GR25'), ch(3, 'GR21')],
      reserveManaged: true,
    });
    expect(three.overKeep).toBe(true);
    const one = decideTunerRoles({
      tuners,
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(one.remaining).toBe(1);
  });

  it('4. 残す台数を1以上にしてある環境はその値を守る', () => {
    const result = decideTunerRoles({
      tuners: [1, 2, 3, 4].map((id) => tuner(id, 'gr', 'reserve')),
      channels: [ch(1, 'GR27'), ch(2, 'GR25')],
      minReserve: { gr: 2, bsCs: 0 },
      reserveManaged: true,
    });
    expect(result.keep).toBe(2);
    expect(result.capacity).toBe(2);
    expect(result.overKeep).toBe(false);
    expect(result.roles.filter((r) => r.role === 'reserve')).toHaveLength(2);
  });

  it('4. 同じ電波の局は1台にまとまり、台数は電波のまとまりで数える', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'reserve'), tuner(2, 'gr', 'reserve')],
      channels: [ch(1, 'GR27'), ch(2, 'GR27'), ch(3, 'GR27')],
      reserveManaged: true,
    });
    expect(result.neededGroups).toBe(1);
    expect(result.overKeep).toBe(false);
  });

  it('4. 残す台数を満たすため、使っていない全録用を予約・視聴用へ回す', () => {
    const result = decideTunerRoles({
      tuners: [
        tuner(1, 'gr', 'timeshift'),
        tuner(2, 'gr', 'timeshift'),
        tuner(3, 'gr', 'timeshift'),
      ],
      channels: [ch(1, 'GR27')],
      pinned: [{ transportGroup: 'GR27', tunerId: 1 }],
      minReserve: { gr: 1, bsCs: 0 },
      reserveManaged: true,
    });
    expect(result.roles.filter((r) => r.role === 'reserve')).toHaveLength(1);
    expect(roleOf(result, 1)).toBe('timeshift');
  });

  it('4. 予約・視聴用が1台もなくなる構成は作らない（使っていない全録用を1台、予約・視聴用にする）', () => {
    const result = decideTunerRoles({
      tuners: [1, 2, 3].map((id) => tuner(id, 'gr', 'timeshift')),
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(result.roles.map((r) => r.role)).toEqual(['timeshift', 'timeshift', 'reserve']);
    expect(result.idle).toEqual([2]);
  });

  it('5. 初期設定の最初の選択も同じ関数で数える（全部が予約・視聴用の状態から）', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'reserve'), tuner(2, 'gr', 'reserve')],
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(roleOf(result, 1)).toBe('timeshift');
    expect(roleOf(result, 2)).toBe('reserve');
  });

  it('6. 譲らないマシン（このマシンを含む）を先に、譲るマシンと共用のマシンを後に上げる', () => {
    const tuners = [
      tuner(1, 'gr', 'reserve', { deferred: true, sortOrder: 1 }),
      tuner(2, 'gr', 'reserve', { deferred: false, sortOrder: 2 }),
      tuner(3, 'gr', 'reserve', { deferred: true, sortOrder: 3 }),
    ];
    const one = decideTunerRoles({ tuners, channels: [ch(1, 'GR27')], reserveManaged: false });
    expect(one.assignment.assignments[0]?.tunerId).toBe(2);
    const two = decideTunerRoles({
      tuners,
      channels: [ch(1, 'GR27'), ch(2, 'GR25')],
      reserveManaged: false,
    });
    expect(two.assignment.assignments.map((a) => a.tunerId).sort()).toEqual([1, 2]);
  });

  it('6. 譲るマシンのチューナーが今の割り当てに使われていれば、そのまま残す', () => {
    const result = decideTunerRoles({
      tuners: [
        tuner(1, 'gr', 'timeshift', { deferred: true }),
        tuner(2, 'gr', 'reserve', { deferred: false }),
        tuner(3, 'gr', 'reserve', { deferred: false }),
      ],
      channels: [ch(1, 'GR27')],
      pinned: [{ transportGroup: 'GR27', tunerId: 1 }],
      reserveManaged: true,
    });
    expect(result.assignment.assignments[0]?.tunerId).toBe(1);
    expect(result.assignment.moved).toEqual([]);
  });
});

describe('decideTunerRoles：配置パターン', () => {
  it('パターン1（このマシンだけ。予約・視聴もMiruneで行う）：全録する放送の種類ごとに1台残す', () => {
    const result = decideTunerRoles({
      tuners: [
        tuner(1, 'gr', 'reserve'),
        tuner(2, 'gr', 'reserve'),
        tuner(3, 'bs_cs', 'reserve'),
        tuner(4, 'bs_cs', 'reserve'),
      ],
      channels: [ch(1, 'GR27'), ch(2, 'BSBS01_0', 'BS')],
      reserveManaged: true,
    });
    expect(result.keep).toBe(2);
    expect(result.capacity).toBe(2);
    expect(result.overKeep).toBe(false);
    expect(roleOf(result, 1)).toBe('timeshift');
    expect(roleOf(result, 3)).toBe('timeshift');
    expect(roleOf(result, 2)).toBe('reserve');
    expect(roleOf(result, 4)).toBe('reserve');
    expect(result.remainingByBand).toEqual({ gr: 0, bsCs: 0 });
  });

  it('パターン2・6（ネットワーク越しのチューナーも対象）：このマシンのチューナーを先に使う', () => {
    const result = decideTunerRoles({
      tuners: [
        tuner(1, 'gr', 'reserve', { sortOrder: 1, deferred: false }),
        tuner(2, 'gr', 'reserve', { sortOrder: 2, deferred: false }),
        tuner(3, 'gr', 'reserve', { sortOrder: 3, deferred: false }),
      ],
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(result.assignment.assignments[0]?.tunerId).toBe(1);
  });

  it('パターン3（予約はチューナーPC側。Bを作らない）：余りは全録用のまま空ける', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'timeshift'), tuner(2, 'gr', 'timeshift')],
      channels: [ch(1, 'GR27')],
      reserveManaged: false,
    });
    expect(result.idle).toEqual([2]);
    expect(result.remaining).toBe(1);
  });

  it('パターン4（既存Mirakurunと共用）：共用のマシンは譲る側として後ろに回す', () => {
    const result = decideTunerRoles({
      tuners: [
        tuner(1, 'gr', 'reserve', { deferred: true, sortOrder: 1 }),
        tuner(2, 'gr', 'reserve', { deferred: true, sortOrder: 2 }),
        tuner(3, 'gr', 'reserve', { deferred: false, sortOrder: 3 }),
      ],
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(result.assignment.assignments[0]?.tunerId).toBe(3);
  });

  it('全録する局がなければ、何も上げない（予約・視聴をMiruneで行う構成）', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'reserve'), tuner(2, 'gr', 'reserve')],
      channels: [ch(1, 'GR27', 'GR', false)],
      reserveManaged: true,
    });
    expect(result.changes).toEqual([]);
    expect(result.remaining).toBe(1);
  });

  it('電波の種類に合うチューナーがなければ、足りないと返す', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'reserve'), tuner(2, 'gr', 'reserve')],
      channels: [ch(1, 'BSBS01_0', 'BS')],
      reserveManaged: true,
    });
    expect(result.assignment.shortages).toHaveLength(1);
  });

  it('使わないチューナーは台数に数えない', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'unused'), tuner(2, 'gr', 'reserve'), tuner(3, 'gr', 'reserve')],
      channels: [ch(1, 'GR27'), ch(2, 'GR25')],
      reserveManaged: true,
    });
    expect(result.capacity).toBe(1);
    expect(result.overKeep).toBe(true);
  });
});

describe('addsGroup', () => {
  it('同じ電波の局がすでに全録されていれば、増えない', () => {
    const channels = [
      { transportGroup: 'GR27', timeshiftEnabled: true },
      { transportGroup: 'GR25', timeshiftEnabled: false },
    ];
    expect(addsGroup(channels, 'GR27')).toBe(false);
    expect(addsGroup(channels, 'GR25')).toBe(true);
    expect(addsGroup(channels, 'GR21')).toBe(true);
  });
});

describe('decideTunerRoles：放送の種類ごとに予約・視聴用を残す', () => {
  const grBs = [
    tuner(1, 'gr', 'reserve'),
    tuner(2, 'gr', 'reserve'),
    tuner(3, 'bs_cs', 'reserve'),
    tuner(4, 'bs_cs', 'reserve'),
  ];

  it('地デジ2台とBS・CS2台で地デジ2局を全録にすると、地デジの予約・視聴用が0台になるので断る', () => {
    const result = decideTunerRoles({
      tuners: grBs,
      channels: [ch(1, 'GR27'), ch(2, 'GR25')],
      reserveManaged: true,
    });
    expect(result.overKeep).toBe(true);
    expect(result.remainingByBand.gr).toBe(0);
  });

  it('あと何局かは、放送の種類ごとに数える', () => {
    const result = decideTunerRoles({
      tuners: grBs,
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(result.overKeep).toBe(false);
    expect(result.remainingByBand).toEqual({ gr: 0, bsCs: 1 });
    expect(result.remaining).toBe(1);
  });

  it('全録していない放送の種類には、予約・視聴用を残さなくてよい', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'reserve'), tuner(2, 'gr', 'reserve'), tuner(3, 'bs_cs', 'reserve')],
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(result.overKeep).toBe(false);
    expect(result.keep).toBe(1);
    expect(result.remainingByBand.gr).toBe(0);
    // BS・CSは1台しかないので、全録を優先して1つ足せる
    expect(result.remainingByBand.bsCs).toBe(1);
  });

  it('受けられるチューナーが1台しかない種類は、予約・視聴用を残さずに全録できる', () => {
    const tuners = [
      tuner(1, 'gr', 'timeshift'),
      tuner(2, 'gr', 'reserve'),
      tuner(3, 'bs_cs', 'timeshift'),
    ];
    const result = decideTunerRoles({
      tuners,
      channels: [ch(1, 'GR27'), ch(2, 'BSBS09_0', 'BS')],
      pinned: [
        { transportGroup: 'GR27', tunerId: 1 },
        { transportGroup: 'BSBS09_0', tunerId: 3 },
      ],
      reserveManaged: true,
    });
    expect(result.overKeep).toBe(false);
    expect(result.changes).toEqual([]);
    expect(result.singleTunerBands).toEqual(['bsCs']);
    // 地デジは2台あるので、1台残す
    const twoGr = decideTunerRoles({
      tuners,
      channels: [ch(1, 'GR27'), ch(4, 'GR25'), ch(2, 'BSBS09_0', 'BS')],
      reserveManaged: true,
    });
    expect(twoGr.overKeep).toBe(true);
    expect(twoGr.reserveLackBands).toEqual(['gr']);
  });

  it('1台しかなくても、残す台数を1以上にしてあればその値を守る', () => {
    const result = decideTunerRoles({
      tuners: [
        tuner(1, 'gr', 'timeshift'),
        tuner(2, 'gr', 'reserve'),
        tuner(3, 'bs_cs', 'reserve'),
      ],
      channels: [ch(1, 'GR27'), ch(2, 'BSBS09_0', 'BS')],
      minReserve: { gr: 0, bsCs: 1 },
      reserveManaged: true,
    });
    expect(result.overKeep).toBe(true);
  });

  it('受けられるチューナーが1台しかない種類をどちらも全録するなら、予約・視聴用が0台の構成も作る', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'reserve'), tuner(2, 'bs_cs', 'reserve')],
      channels: [ch(1, 'GR27'), ch(2, 'BSBS09_0', 'BS')],
      reserveManaged: true,
    });
    expect(result.overKeep).toBe(false);
    expect(result.keep).toBe(0);
    expect(result.roles.map((r) => r.role)).toEqual(['timeshift', 'timeshift']);
  });

  it('チューナーが1台のみでも、全録すれば予約・視聴用は0台になる', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'any', 'reserve')],
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(result.overKeep).toBe(false);
    expect(result.roles.map((r) => r.role)).toEqual(['timeshift']);
  });

  it('1台しかない種類を全録しても、残す台数を1以上にしてあれば断る', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'reserve'), tuner(2, 'bs_cs', 'reserve')],
      channels: [ch(1, 'GR27'), ch(2, 'BSBS09_0', 'BS')],
      minReserve: { gr: 1, bsCs: 0 },
      reserveManaged: true,
    });
    expect(result.overKeep).toBe(true);
  });

  it('共用のチューナーは、どちらの種類の予約・視聴用にも数えるが、二重には数えない', () => {
    const tuners = [
      tuner(1, 'gr', 'reserve'),
      tuner(2, 'bs_cs', 'reserve'),
      tuner(3, 'any', 'reserve'),
    ];
    const both = decideTunerRoles({
      tuners,
      channels: [ch(1, 'GR27'), ch(2, 'BSBS01_0', 'BS')],
      reserveManaged: true,
    });
    // 全録に2台（地デジ専用、BS・CS専用）を使い、残る共用1台は片方にしか足りない
    expect(both.overKeep).toBe(true);
    // 足りない放送の種類を名指しできる（共用で片方を埋めても、どちらも専用の予約・視聴用がない）
    expect(both.reserveLackBands).toEqual(['gr', 'bsCs']);
    const one = decideTunerRoles({
      tuners,
      channels: [ch(1, 'GR27')],
      reserveManaged: true,
    });
    expect(one.overKeep).toBe(false);
    expect(one.reserveLackBands).toEqual([]);
  });

  it('残す台数を1以上にしてあれば、全録していない種類でもその値を守る', () => {
    const result = decideTunerRoles({
      tuners: [
        tuner(1, 'gr', 'reserve'),
        tuner(2, 'gr', 'reserve'),
        tuner(3, 'bs_cs', 'timeshift'),
      ],
      channels: [ch(1, 'GR27')],
      minReserve: { gr: 0, bsCs: 1 },
      reserveManaged: true,
    });
    expect(result.keep).toBe(2);
  });
});

describe('decideTunerRoles：全録する局がないとき', () => {
  it('全録用を1台残し、残りは戻せる（全録用が0台だと設定を作れない）', () => {
    const tuners = [
      tuner(1, 'gr', 'timeshift'),
      tuner(2, 'gr', 'timeshift'),
      tuner(3, 'gr', 'reserve'),
    ];
    const save = decideTunerRoles({ tuners, channels: [], reserveManaged: true });
    expect(save.releasable).toEqual([2]);
    expect(save.changes).toEqual([]);
    const settled = decideTunerRoles({ tuners, channels: [], reserveManaged: true, settle: true });
    expect(settled.roles.map((r) => r.role)).toEqual(['timeshift', 'reserve', 'reserve']);
    expect(settled.releasable).toEqual([]);
  });

  it('1台しかなければ、戻さない（結果の帯にも「使えるようにします」を出さない）', () => {
    const result = decideTunerRoles({
      tuners: [tuner(1, 'gr', 'timeshift')],
      channels: [],
      reserveManaged: true,
      settle: true,
    });
    expect(roleOf(result, 1)).toBe('timeshift');
    expect(result.releasable).toEqual([]);
    expect(result.changes).toEqual([]);
  });
});
