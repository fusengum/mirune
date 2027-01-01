/**
 * チューナーの用途をMiruneが自動で決める。
 *
 * 副作用のない関数で、保存のAPI（サーバー）、保存前の見積もり（ブラウザ）、初期設定ウィザード、
 * メンテナンス時刻に空きを戻す処理が同じ判定を使う。言葉（画面に出す文）はここでは作らない。
 *
 * 決め方：
 *  1. 「使わない」のチューナーには触れない
 *  2. 今その電波を録っているチューナーは全録用のまま（固定を守る）。足りない分を、
 *     今すでに全録用のもの → 譲らないマシン（このマシンを含む）→ 譲るマシンと共用のマシンの順に、
 *     その中は並び順（sortOrder）で上げる。専用を先に、共用は足りない分だけ（assignTunersと同じ）
 *  3. 全録に使わないチューナーは、予約・視聴をMiruneで行う構成では予約・視聴用にする。ただし保存のときは、
 *     今全録用のものを下げない（settle = trueのメンテナンス時刻の処理が下げる）。
 *     予約・視聴をMiruneで行わない構成では、予約・視聴用にせず全録用のまま空けておく
 *  4. 予約・視聴をMiruneで行う構成では、全録している放送の種類（地デジ、BS・CS）ごとに、その種類を受けられる予約・視聴用を
 *     1台残す（「残す台数」が1以上ならその値）。地デジとBS・CSの両方を全録するなら、それぞれ1台。
 *     その種類を受けられるチューナーが1台しかないときは残さず、全録を優先する（その種類の予約録画と視聴はできない）。
 *     そのため、予約・視聴用が全体で0台になる構成も作る（地デジ1台とBS・CS1台で両方を全録する、チューナー1台のみ、など）
 *  5. 全録する局がないときは、全録用のチューナーを1台残す（全録用が0台だと、全録のmirakcの設定を作れない）
 *
 * @see docs/design/settings-rethink.md §6
 * @see docs/design/no-reserve-tuner.md
 * @module
 */

import {
  type PinnedTuner,
  type TunerAssignmentResult,
  type TunerBand,
  assignTuners,
} from './assign-tuners';
import type { PlanChannel, TunerRole } from './tuner-plan';

/** チューナーの用途の決め方。auto（Miruneが決める）、manual（利用者が1台ずつ決める） */
export const TUNER_ROLE_MODES = ['auto', 'manual'] as const;
/** チューナーの用途の決め方 */
export type TunerRoleMode = (typeof TUNER_ROLE_MODES)[number];

/** 用途を決める対象のチューナー */
export interface RoleTuner {
  /** チューナーのID */
  id: number;
  /** 受信できる放送 */
  band: TunerBand;
  /** 並び順。小さいほど先に全録用へ上げる */
  sortOrder: number;
  /** 今の用途 */
  role: TunerRole;
  /** 後回しにするチューナー：ほかの録画に譲るマシン、既存のMirakurunと共用するマシン（配置パターン4） */
  deferred?: boolean;
}

/** {@link decideTunerRoles}への入力 */
export interface DecideTunerRolesInput {
  /** チューナー */
  tuners: readonly RoleTuner[];
  /** 局 */
  channels: readonly PlanChannel[];
  /** 今反映されている全録の割り当て（固定を守る） */
  pinned?: readonly PinnedTuner[];
  /** 予約録画と視聴もMiruneで行う（予約・視聴の仕組みを準備している） */
  reserveManaged: boolean;
  /** 利用者が決めた「予約録画と視聴のために残す台数」 */
  minReserve?: { gr: number; bsCs: number };
  /** true：全録に使っていない全録用のチューナーを、予約・視聴用へ戻す（メンテナンス時刻の処理） */
  settle?: boolean;
}

/** {@link decideTunerRoles}の結果 */
export interface DecideTunerRolesResult {
  /** 全チューナーの用途（入力の順） */
  roles: { id: number; role: TunerRole }[];
  /** 全録する局の割り当て */
  assignment: TunerAssignmentResult;
  /** 全録する電波のまとまりの数 */
  neededGroups: number;
  /** 予約・視聴のために残す台数（予約・視聴をMiruneで行わない構成は0） */
  keep: number;
  /** 全録に使える電波のまとまりの数（自動で決められるチューナーの数 − 残す台数） */
  capacity: number;
  /** あと全録に足せる電波のまとまりの数（地デジ → BS・CSの順に足した合計） */
  remaining: number;
  /** 放送の種類ごとの、あと全録に足せる電波のまとまりの数（それぞれ、今の構成に足したとき） */
  remainingByBand: { gr: number; bsCs: number };
  /** 残す台数を守ると、全録する局が多すぎる */
  overKeep: boolean;
  /** overKeepのとき、予約・視聴用が足りない放送の種類（画面の文で名指しする）。足りていれば空 */
  reserveLackBands: KeepBand[];
  /** 全録に使っていないが、全録用のままのチューナー */
  idle: number[];
  /** 今は全録用だが、全録に使っておらず、予約・視聴用へ戻せるチューナー（予約・視聴をMiruneで行う構成のみ） */
  releasable: number[];
  /** 今の用途から変わるチューナー */
  changes: { id: number; from: TunerRole; to: TunerRole }[];
  /** 受けられるチューナーが1台しかない放送の種類（予約・視聴をMiruneで行う構成のみ）。全録すると予約・視聴用は残らない */
  singleTunerBands: KeepBand[];
}

const bandKey = (band: TunerBand): 'gr' | 'bsCs' | 'any' => (band === 'bs_cs' ? 'bsCs' : band);

/**
 * 予約・視聴用に残す台数（地デジ／BS・CS）に対して、共用で埋めたうえで足りない台数を求める。
 *
 * @param need 残す台数
 * @param tuners チューナーの放送と用途
 * @returns 足りない台数
 */
function reserveShortage(
  need: { gr: number; bsCs: number },
  tuners: readonly { band: TunerBand; role: TunerRole }[],
): number {
  const have = { gr: 0, bsCs: 0, any: 0 };
  for (const t of tuners) if (t.role === 'reserve') have[bandKey(t.band)] += 1;
  const grShort = Math.max(0, need.gr - have.gr);
  const bsShort = Math.max(0, need.bsCs - have.bsCs);
  return Math.max(0, grShort + bsShort - have.any);
}

/**
 * 予約・視聴用が足りない放送の種類を求める。
 *
 * @param need 残す台数
 * @param tuners チューナーの放送と用途
 * @returns 足りない放送の種類。共用のチューナーで埋まるときは空
 */
function reserveLackBands(
  need: { gr: number; bsCs: number },
  tuners: readonly { band: TunerBand; role: TunerRole }[],
): KeepBand[] {
  if (reserveShortage(need, tuners) === 0) return [];
  const have = { gr: 0, bsCs: 0, any: 0 };
  for (const t of tuners) if (t.role === 'reserve') have[bandKey(t.band)] += 1;
  return (['gr', 'bsCs'] as const).filter((band) => need[band] > have[band]);
}

const RANK = 1_000_000;

/** 予約・視聴用を残す放送の種類。地デジ（gr）とBS・CS（bsCs） */
export type KeepBand = 'gr' | 'bsCs';
const keepBandOf = (type: PlanChannel['type']): KeepBand => (type === 'GR' ? 'gr' : 'bsCs');

/**
 * その放送の種類を受けられるチューナー（共用を含む）が1台しかない種類を求める。
 *
 * @param pool 自動で決められるチューナー
 * @returns 1台しかない放送の種類
 */
const singleTunerBandsOf = (pool: readonly RoleTuner[]): KeepBand[] =>
  (['gr', 'bsCs'] as const).filter(
    (band) => pool.filter((t) => t.band === 'any' || bandKey(t.band) === band).length === 1,
  );

interface Evaluation {
  assignment: TunerAssignmentResult;
  used: Set<number>;
  next: Map<number, TunerRole>;
  sortKey: Map<number, number>;
  /** 全録用に上げずに残しておく1台（全録する局がないとき。全録用が0台になると設定を作れない） */
  anchor: number | null;
  /** 残す台数（放送の種類ごと）に対して足りない台数。0なら守れている */
  lack: number;
  /** 予約・視聴用が足りない放送の種類 */
  lackBands: KeepBand[];
  need: { gr: number; bsCs: number };
}

/**
 * 全録する局（enabled）に対して、チューナーの用途を決め、予約・視聴用を残せているかを数える。
 *
 * @param input 決めるための入力
 * @param pool 自動で決められるチューナー
 * @param enabled 全録する局
 * @returns 用途と、足りない台数などの評価
 */
function evaluate(
  input: DecideTunerRolesInput,
  pool: readonly RoleTuner[],
  enabled: readonly PlanChannel[],
): Evaluation {
  const minReserve = input.minReserve ?? { gr: 0, bsCs: 0 };
  // 上げる順：今すでに全録用 → 譲らない → 譲る・共用。その中は並び順
  const ranked = pool.map((t) => ({
    id: t.id,
    band: t.band,
    sortOrder:
      (t.role === 'timeshift' ? 0 : 2 * RANK) + (t.deferred === true ? RANK : 0) + t.sortOrder,
  }));
  const assignment = assignTuners(enabled, ranked, input.pinned ?? []);
  const used = new Set(assignment.assignments.map((a) => a.tunerId));
  const sortKey = new Map(ranked.map((t) => [t.id, t.sortOrder]));
  const reserveManaged = input.reserveManaged;

  // 全録する局がないとき、全録用に残す1台（今、全録用のうち最も優先するもの）。これを予約・視聴用へ戻すと、
  // 全録用のチューナーが0台になり、全録のmirakcの設定を作れない
  const anchor =
    reserveManaged && used.size === 0
      ? ([...pool]
          .filter((t) => t.role === 'timeshift')
          .sort((a, b) => (sortKey.get(a.id) ?? 0) - (sortKey.get(b.id) ?? 0))[0]?.id ?? null)
      : null;

  const next = new Map<number, TunerRole>();
  for (const t of input.tuners) {
    if (t.role === 'unused') next.set(t.id, 'unused');
    else if (used.has(t.id) || t.id === anchor) next.set(t.id, 'timeshift');
    else if (!reserveManaged) next.set(t.id, 'timeshift');
    else if (t.role === 'timeshift' && input.settle !== true) next.set(t.id, 'timeshift');
    else next.set(t.id, 'reserve');
  }

  // 全録している放送の種類ごとに、予約・視聴用を1台以上（「残す台数」が1以上ならその値）残す。
  // 受けられるチューナーが1台しかない種類は、全録を優先して残さない
  const single = singleTunerBandsOf(pool);
  const keepFor = (band: KeepBand): boolean =>
    enabled.some((c) => keepBandOf(c.type) === band) && !single.includes(band);
  const need = reserveManaged
    ? {
        gr: Math.max(minReserve.gr, keepFor('gr') ? 1 : 0),
        bsCs: Math.max(minReserve.bsCs, keepFor('bsCs') ? 1 : 0),
      }
    : { gr: 0, bsCs: 0 };
  let lack = 0;
  let lackBands: KeepBand[] = [];
  if (reserveManaged) {
    const idleFirst = pool
      .filter((t) => next.get(t.id) === 'timeshift' && !used.has(t.id) && t.id !== anchor)
      .sort((a, b) => (sortKey.get(b.id) ?? 0) - (sortKey.get(a.id) ?? 0));
    const view = () => input.tuners.map((t) => ({ band: t.band, role: next.get(t.id) ?? t.role }));
    const lacking = () => reserveShortage(need, view());
    for (const t of idleFirst) {
      const before = lacking();
      if (before === 0) break;
      next.set(t.id, 'reserve');
      if (lacking() >= before) next.set(t.id, 'timeshift');
    }
    lack = lacking();
    lackBands = reserveLackBands(need, view());
  }
  return { assignment, used, next, sortKey, anchor, lack, lackBands, need };
}

/**
 * 局を足したあとも、台数が足りて、予約・視聴用も残せるか判定する。
 *
 * @param input 決めるための入力
 * @param pool 自動で決められるチューナー
 * @param channels 足したあとの全録する局
 * @returns 残せるならtrue
 */
const fitsAfterAdding = (
  input: DecideTunerRolesInput,
  pool: readonly RoleTuner[],
  channels: readonly PlanChannel[],
): boolean => {
  const result = evaluate(input, pool, channels);
  return result.assignment.shortages.length === 0 && result.lack === 0;
};

/**
 * 電波のまとまりをあといくつ足せるか数える（足したときの台数と残す台数で判定する）。
 *
 * @param input 決めるための入力
 * @param pool 自動で決められるチューナー
 * @param base 今の全録する局
 * @param type 足す局の放送の種類
 * @returns 足せる数と、足した局を含む一覧
 */
function growable(
  input: DecideTunerRolesInput,
  pool: readonly RoleTuner[],
  base: readonly PlanChannel[],
  type: PlanChannel['type'],
): { count: number; channels: PlanChannel[] } {
  const channels = [...base];
  let count = 0;
  for (let i = 0; i <= pool.length; i += 1) {
    const virtual: PlanChannel = {
      id: -(i + 1),
      name: '',
      mirakcServiceId: -(i + 1),
      type,
      transportGroup: `__virtual_${type}_${i}`,
      timeshiftEnabled: true,
    };
    if (!fitsAfterAdding(input, pool, [...channels, virtual])) break;
    channels.push(virtual);
    count += 1;
  }
  return { count, channels };
}

/**
 * チューナーの用途を決める。
 *
 * @param input 決めるための入力
 * @returns 用途と、残りの台数などの見積もり
 */
export function decideTunerRoles(input: DecideTunerRolesInput): DecideTunerRolesResult {
  // 自動で決められるチューナー。「使わない」は除く
  const pool = input.tuners.filter((t) => t.role !== 'unused');
  const enabled = input.channels.filter((c) => c.timeshiftEnabled);
  const neededGroups = new Set(enabled.map((c) => c.transportGroup)).size;
  const { assignment, used, next, anchor, lack, lackBands, need } = evaluate(input, pool, enabled);

  const reserveManaged = input.reserveManaged;
  const overKeep =
    reserveManaged && neededGroups > 0 && lack > 0 && assignment.shortages.length === 0;
  const keep = reserveManaged ? need.gr + need.bsCs : 0;
  const capacity = Math.max(0, pool.length - keep);
  const idle = pool
    .filter((t) => next.get(t.id) === 'timeshift' && !used.has(t.id))
    .map((t) => t.id);
  // あと足せる電波のまとまり：放送の種類ごと（それぞれ、今の構成に1つ足したとき）と、地デジ → BS・CSの順に足した合計
  const gr = growable(input, pool, enabled, 'GR');
  const bsCs = growable(input, pool, enabled, 'BS');
  const total = gr.count + growable(input, pool, gr.channels, 'BS').count;
  return {
    roles: input.tuners.map((t) => ({ id: t.id, role: next.get(t.id) ?? t.role })),
    assignment,
    neededGroups,
    keep,
    capacity,
    remaining: total,
    remainingByBand: { gr: gr.count, bsCs: bsCs.count },
    overKeep,
    reserveLackBands: overKeep ? lackBands : [],
    idle,
    // 全録する局がないとき、全録用に残す1台は戻せない
    releasable: reserveManaged ? idle.filter((id) => id !== anchor) : [],
    changes: input.tuners
      .filter((t) => next.get(t.id) !== t.role)
      .map((t) => ({ id: t.id, from: t.role, to: next.get(t.id) ?? t.role })),
    singleTunerBands: reserveManaged ? singleTunerBandsOf(pool) : [],
  };
}

/**
 * 全録する局を1つ足すと、電波のまとまりが1つ増えるか（その局の電波がすでに全録されていれば増えない）。
 * 局のラベルで、あと何局選べるかを数えるのに使う。
 *
 * @param channels 局（電波のまとまりと、全録するか）
 * @param transportGroup 足す局の電波のまとまり
 * @returns 電波のまとまりが増えるならtrue
 */
export function addsGroup(
  channels: readonly Pick<PlanChannel, 'transportGroup' | 'timeshiftEnabled'>[],
  transportGroup: string,
): boolean {
  return !channels.some((c) => c.timeshiftEnabled && c.transportGroup === transportGroup);
}
