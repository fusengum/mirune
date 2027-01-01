/**
 * 予約・視聴用チューナーの数に対する、予約の重なりの計算。副作用のない関数のみ。
 *
 * 録画の仕組み（mirakc）は登録の時点で重なりを見ず、開始の時点で空きがなければ失敗にするだけなので、Miruneが数える。
 * - 占有区間は`[start − 15秒, end + 2秒]`（開始の準備と、番組の終わりの余白）
 * - 同じ電波（transport_group）で区間が重なる予約は1本で数える（mirakcがチューナーを共有する）
 * - 足りる条件は、使う電波のそれぞれに、その種類を受けられるチューナーを1本ずつ別々に割り当てられること（二部グラフのマッチング）。
 * - 足りないとき失敗するのは、優先度が低いもの、同じ優先度ならあとから始まるもの（先に取った側が持ち続け、
 *   厳密に高い優先度だけが奪える。奪われた側は途中で切れる）
 *
 * @see docs/design/reservation.md §5.1
 * @module
 */
import { type ChannelType, tunerChannelTypes } from './assign-tuners';

/** 録画の開始前に、チューナーを取って準備する時間（ミリ秒） */
export const RESERVATION_PREP_MS = 15_000;
/** 番組の終わりに足す余白（ミリ秒） */
export const RESERVATION_END_MARGIN_MS = 2_000;

/** 予約・視聴用チューナーが受けられる放送の帯（地デジ、BS・CS、どちらも） */
export type PlanBand = 'gr' | 'bs_cs' | 'any';

/** 予約・視聴用チューナー1台の、受けられる放送 */
export interface ReserveTunerBand {
  /** 受けられる放送の帯 */
  band: PlanBand;
}

/** 重なりの計算に渡す予約 */
export interface PlanReservation {
  /** 予約の番号 */
  id: number;
  /** 番組の開始の時刻 */
  startAt: Date;
  /** 番組の終了の時刻 */
  endAt: Date;
  /** 同じ電波のまとまり（channels.transport_group） */
  transportGroup: string;
  /** 放送の種類 */
  channelType: ChannelType;
  /** 録画の仕組みの優先度（1がふつう、2が「優先」） */
  priority: number;
}

/** 重なりの計算の結果 */
export interface PlanResult {
  /** 録画できない見込みの予約の番号 */
  conflicts: Set<number>;
}

/** 同じ電波で区間が重なる予約のまとまり。チューナー1本を使う */
interface Cluster {
  /** 電波のまとまり */
  transportGroup: string;
  /** 放送の種類 */
  type: ChannelType;
  /** まとまりの予約 */
  members: PlanReservation[];
  /** メンバーの優先度の最大 */
  maxPriority: number;
  /** 占有の終わり（メンバーの最も遅い終わり + 余白） */
  end: number;
}

/**
 * 電波の種類の並び（clusterTypes）に、受けられるチューナー（tunerTypes）を1本ずつ別々に割り当てられるか。
 * 本数は多くても十数本なので、増加道を探す素直なマッチングで足りる
 *
 * @param tunerTypes チューナーごとの、受けられる放送の種類
 * @param clusterTypes 割り当てる電波の種類
 * @returns 割り当てられればtrue
 */
function fits(
  tunerTypes: readonly (readonly ChannelType[])[],
  clusterTypes: readonly ChannelType[],
): boolean {
  if (clusterTypes.length > tunerTypes.length) return false;
  const owner: (number | undefined)[] = tunerTypes.map(() => undefined);
  const tryAssign = (cluster: number, seen: boolean[]): boolean => {
    const type = clusterTypes[cluster];
    for (let t = 0; t < tunerTypes.length; t += 1) {
      if (seen[t] === true || type === undefined || !(tunerTypes[t] ?? []).includes(type)) continue;
      seen[t] = true;
      const current = owner[t];
      if (current === undefined || tryAssign(current, seen)) {
        owner[t] = cluster;
        return true;
      }
    }
    return false;
  };
  return clusterTypes.every((_, cluster) => tryAssign(cluster, []));
}

/**
 * 予約の占有の始まり
 *
 * @param r 予約
 * @returns 占有の始まり（エポックミリ秒）
 */
const startOf = (r: PlanReservation): number => r.startAt.getTime() - RESERVATION_PREP_MS;
/**
 * 予約の占有の終わり
 *
 * @param r 予約
 * @returns 占有の終わり（エポックミリ秒）
 */
const endOf = (r: PlanReservation): number => r.endAt.getTime() + RESERVATION_END_MARGIN_MS;

/**
 * どの予約が録画できない見込みかを決める。開始の早い順（同じなら優先度の高い順）にチューナーを取っていく
 *
 * @param tuners 予約・視聴用チューナー
 * @param reservations 予約
 * @returns 録画できない見込みの予約の番号
 */
export function planReservations(
  tuners: readonly ReserveTunerBand[],
  reservations: readonly PlanReservation[],
): PlanResult {
  const tunerTypes = tuners.map((tuner) => tunerChannelTypes(tuner));
  const conflicts = new Set<number>();
  const sorted = [...reservations].sort(
    (a, b) => startOf(a) - startOf(b) || b.priority - a.priority || a.id - b.id,
  );
  let active: Cluster[] = [];

  for (const r of sorted) {
    const start = startOf(r);
    active = active.filter((cluster) => cluster.end > start);
    const same = active.find((cluster) => cluster.transportGroup === r.transportGroup);
    if (same !== undefined) {
      same.members.push(r);
      same.maxPriority = Math.max(same.maxPriority, r.priority);
      same.end = Math.max(same.end, endOf(r));
      continue;
    }
    const typesWith = (list: readonly Cluster[]) => [
      ...list.map((cluster) => cluster.type),
      r.channelType,
    ];
    const next: Cluster = {
      transportGroup: r.transportGroup,
      type: r.channelType,
      members: [r],
      maxPriority: r.priority,
      end: endOf(r),
    };
    if (fits(tunerTypes, typesWith(active))) {
      active.push(next);
      continue;
    }
    // 奪えるのは、使っている全員より厳密に高い優先度のとき。外して足りるようになるクラスターのうち、
    // 優先度の低いもの、同じなら開始の遅いものを奪う
    const victims = active
      .filter((cluster) => cluster.maxPriority < r.priority)
      .filter((cluster) => {
        const rest = active.filter((c) => c !== cluster);
        return fits(tunerTypes, typesWith(rest));
      })
      .sort(
        (a, b2) =>
          a.maxPriority - b2.maxPriority ||
          Math.max(...b2.members.map(startOf)) - Math.max(...a.members.map(startOf)),
      );
    const victim = victims[0];
    if (victim === undefined) {
      conflicts.add(r.id);
      continue;
    }
    for (const member of victim.members) conflicts.add(member.id);
    active = active.filter((cluster) => cluster !== victim);
    active.push(next);
  }
  return { conflicts };
}

/** 予約を1つ足したときの見込み */
export interface CandidateCheck {
  /** 追加しようとしている予約が録画できない見込み */
  candidateFails: boolean;
  /** 追加によって新しく録画できなくなる、または追加の予約と重なって足りない原因になる予約の番号 */
  affected: number[];
}

/**
 * 予約を1つ足したときの見込み。足す予約が失敗するか、足すことでほかの予約が失敗するようになるかを返す。
 * 画面の確認「この時間帯はチューナーが足りません。重なる予約：…」に使う
 *
 * @param tuners 予約・視聴用チューナー
 * @param existing すでにある予約
 * @param candidate 足す予約
 * @returns 見込み
 */
export function checkCandidate(
  tuners: readonly ReserveTunerBand[],
  existing: readonly PlanReservation[],
  candidate: PlanReservation,
): CandidateCheck {
  const before = planReservations(tuners, existing).conflicts;
  const after = planReservations(tuners, [...existing, candidate]).conflicts;
  const candidateFails = after.has(candidate.id);
  const newlyFailing = [...after].filter((id) => id !== candidate.id && !before.has(id));
  if (candidateFails) {
    // 足す予約と区間が重なる既存の予約（足りない原因）
    const overlapping = existing
      .filter((r) => startOf(r) < endOf(candidate) && endOf(r) > startOf(candidate))
      .map((r) => r.id);
    return { candidateFails, affected: overlapping };
  }
  return { candidateFails, affected: newlyFailing };
}

/**
 * 予約の画面の「チューナーごと」の列の割り当て
 *
 * @see docs/design/reservation.md §15.2
 */
export interface TunerLanes {
  /** 録画できる見込みの予約 → チューナーの番号（渡したチューナーの並びの添え字） */
  tuner: Map<number, number>;
  /** 録画できない見込みの予約 → 「録画できない見込み」の列の中の位置（重なるものを左右に分ける） */
  missed: Map<number, number>;
  /** 「録画できない見込み」の列の中の数（重なりの最大）。なければ0 */
  missedLanes: number;
}

/**
 * 予約をチューナーの列に割り当てる（見込み。録画の仕組みが実際に使うチューナーとは違うことがある）。
 * 開始の早い順に、同じ電波の予約が使っているチューナーがあればそこへ（1本で一緒に録る）、なければ空いていて
 * 受けられるチューナーのうち、受けられる放送の少ないものへ。`conflicts`（planReservationsの結果）は
 * 「録画できない見込み」の列に置く。占有の区間は重なりの計算と同じ（準備の15秒と終わりの余白2秒を含む）
 *
 * @param tuners 予約・視聴用チューナー
 * @param reservations 予約
 * @param conflicts planReservationsの結果の、録画できない見込みの予約の番号
 * @returns 列の割り当て
 */
export function planTunerLanes(
  tuners: readonly ReserveTunerBand[],
  reservations: readonly PlanReservation[],
  conflicts: ReadonlySet<number>,
): TunerLanes {
  const tunerTypes = tuners.map((tuner) => tunerChannelTypes(tuner));
  const byNarrow = tunerTypes
    .map((types, index) => ({ index, width: types.length }))
    .sort((a, b) => a.width - b.width || a.index - b.index);
  const sorted = [...reservations].sort(
    (a, b) => startOf(a) - startOf(b) || b.priority - a.priority || a.id - b.id,
  );
  const placed: PlanReservation[][] = tuners.map(() => []);
  const missedPlaced: PlanReservation[][] = [];
  const overlaps = (a: PlanReservation, b: PlanReservation): boolean =>
    startOf(a) < endOf(b) && endOf(a) > startOf(b);
  const tuner = new Map<number, number>();
  const missed = new Map<number, number>();

  for (const r of sorted) {
    if (conflicts.has(r.id)) {
      let lane = missedPlaced.findIndex((list) => list.every((other) => !overlaps(other, r)));
      if (lane === -1) {
        lane = missedPlaced.length;
        missedPlaced.push([]);
      }
      missedPlaced[lane]?.push(r);
      missed.set(r.id, lane);
      continue;
    }
    const receives = (index: number) => (tunerTypes[index] ?? []).includes(r.channelType);
    const shared = byNarrow.find(
      ({ index }) =>
        receives(index) &&
        (placed[index] ?? []).some(
          (other) => other.transportGroup === r.transportGroup && overlaps(other, r),
        ),
    );
    const free = byNarrow.find(
      ({ index }) => receives(index) && (placed[index] ?? []).every((other) => !overlaps(other, r)),
    );
    // shortcut: 空きがない（重なりの計算は足りるとしたが、途中で入れ替えないと収まらない）ときは、受けられる
    // 最初のチューナーに重ねて置く。行の割り当ては見込みなので、入れ替えの計算はしない
    const chosen = shared ?? free ?? byNarrow.find(({ index }) => receives(index));
    if (chosen === undefined) {
      missed.set(r.id, 0);
      continue;
    }
    placed[chosen.index]?.push(r);
    tuner.set(r.id, chosen.index);
  }
  return { tuner, missed, missedLanes: missedPlaced.length };
}
