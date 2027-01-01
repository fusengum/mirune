/**
 * 全録する局を、電波のまとまり（transport_group）ごとにチューナーへ割り当てる。副作用のない関数だけ。
 *
 * 専用のチューナーから先に使い、共用（any）は足りない分だけに回す。今の割り当てがまだ成り立つ間は、
 * そのチューナーを維持する。
 *
 * @see docs/design/skeleton.md §6.3
 * @module
 */
/** チューナーが受信できる放送。gr：地デジ専用、bs_cs：BS・CS専用、any：どれでも受けられる共用 */
export type TunerBand = 'gr' | 'bs_cs' | 'any';
/** 局の種類（地デジ、BS、CS） */
export type ChannelType = 'GR' | 'BS' | 'CS';

/** チューナーのbandごとに、受けられる局の種類 */
export const BAND_CHANNEL_TYPES: Record<TunerBand, readonly ChannelType[]> = {
  gr: ['GR'],
  bs_cs: ['BS', 'CS'],
  any: ['GR', 'BS', 'CS'],
};

/**
 * チューナーが受けられる局の種類。mirakcのtuners[].typesの元になる。
 *
 * @param tuner 対象のチューナー
 * @returns 受けられる局の種類
 */
export function tunerChannelTypes(tuner: { band: TunerBand }): ChannelType[] {
  return [...BAND_CHANNEL_TYPES[tuner.band]];
}

/** 割り当ての対象になる全録用のチューナー */
export interface AssignableTuner {
  /** チューナーのID */
  id: number;
  /** 受信できる放送 */
  band: TunerBand;
  /** 割り当てるときの優先順。小さい方から使う */
  sortOrder: number;
}

/** 全録する局 */
export interface AssignableChannel {
  /** mirakcのサービスID */
  mirakcServiceId: number;
  /** 局の種類 */
  type: ChannelType;
  /** 同じ電波（1つのチューナーで同時に受信できる範囲）を示す識別子 */
  transportGroup: string;
}

/** 電波のまとまり1つの割り当て先 */
export interface TunerAssignment {
  /** 電波のまとまり */
  transportGroup: string;
  /** 局の種類 */
  type: ChannelType;
  /** 割り当てたチューナーのID */
  tunerId: number;
  /** まとまりに含まれる局のmirakcのサービスID */
  mirakcServiceIds: number[];
}

/** チューナーが足りず、割り当てられなかった電波のまとまり */
export interface TunerShortage {
  /** 電波のまとまり */
  transportGroup: string;
  /** 局の種類 */
  type: ChannelType;
  /** まとまりに含まれる局のmirakcのサービスID */
  mirakcServiceIds: number[];
}

/** 割り当ての結果 */
export interface TunerAssignmentResult {
  /** 割り当てられた電波のまとまり */
  assignments: TunerAssignment[];
  /** 割り当てるチューナーが足りない電波のまとまり。空なら台数は足りている */
  shortages: TunerShortage[];
  /**
   * 今の割り当て（pinned）から別のチューナーへ移る電波のまとまり（名前順）。移る電波の局は、反映で全録が途切れる。
   * 新しく全録を始める電波と、全録をやめる電波は含まない
   */
  moved: string[];
}

/** 今反映されている割り当て（電波のまとまり → チューナー）。直近に反映した全録の設定から読む（pinnedTunersFromConfig） */
export interface PinnedTuner {
  /** 電波のまとまり */
  transportGroup: string;
  /** 割り当て済みのチューナーのID */
  tunerId: number;
}

interface Group {
  transportGroup: string;
  type: ChannelType;
  mirakcServiceIds: number[];
}

const bandsFor = (type: ChannelType): { own: TunerBand; shared: TunerBand } => ({
  own: type === 'GR' ? 'gr' : 'bs_cs',
  shared: 'any',
});

const groupOrder = (a: Group, b: Group) =>
  Number(a.type !== 'GR') - Number(b.type !== 'GR') ||
  a.transportGroup.localeCompare(b.transportGroup);

/**
 * 受信できる放送が合うか（専用か共用）。
 *
 * @param tuner チューナー
 * @param type 局の種類
 * @returns 合えばtrue
 */
const fits = (tuner: AssignableTuner, type: ChannelType) => {
  const { own, shared } = bandsFor(type);
  return tuner.band === own || tuner.band === shared;
};

/**
 * 電波のまとまりを、チューナーへ割り当てる。
 *
 * @param groups 電波のまとまり
 * @param tuners 割り当て先の候補
 * @param pinned 電波のまとまり → 今のチューナーID
 * @returns 割り当てと、足りなかったまとまり
 */
function assignGroups(
  groups: readonly Group[],
  tuners: readonly AssignableTuner[],
  pinned: ReadonlyMap<string, number>,
): { assignments: TunerAssignment[]; shortages: TunerShortage[] } {
  const free = [...tuners].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
  const assignments: TunerAssignment[] = [];
  const shortages: TunerShortage[] = [];

  // 地デジとBS・CSは専用のチューナーが別なので、共用を取り合うのは溢れた分だけになる。
  // 順序を固定して、どの局が足りないと出るかを毎回同じにする
  const ordered = [...groups].sort(groupOrder);

  // 今の割り当てのうち、まだ成り立つもの（そのチューナーが今も全録用で、受信できる放送が合う）をそのまま残す。
  // 残さないと、1つの電波を足しただけでほかの電波のチューナーまで入れ替わり、その局の全録が途切れる
  const rest: Group[] = [];
  for (const group of ordered) {
    const tunerId = pinned.get(group.transportGroup);
    const index = free.findIndex((tuner) => tuner.id === tunerId && fits(tuner, group.type));
    const kept = index < 0 ? undefined : free.splice(index, 1)[0];
    if (kept === undefined) rest.push(group);
    else assignments.push({ ...group, tunerId: kept.id });
  }

  const take = (band: TunerBand): AssignableTuner | undefined => {
    const index = free.findIndex((tuner) => tuner.band === band);
    return index < 0 ? undefined : free.splice(index, 1)[0];
  };

  const overflow: Group[] = [];
  for (const group of rest) {
    const tuner = take(bandsFor(group.type).own);
    if (tuner === undefined) overflow.push(group);
    else assignments.push({ ...group, tunerId: tuner.id });
  }
  for (const group of overflow) {
    const tuner = take(bandsFor(group.type).shared);
    if (tuner === undefined) shortages.push(group);
    else assignments.push({ ...group, tunerId: tuner.id });
  }

  assignments.sort(groupOrder);
  return { assignments, shortages };
}

/**
 * 全録する局を、電波のまとまり（transport_group）ごとに1台のチューナーへ割り当てる。
 *
 * 受信できる放送が合うチューナーのうち、専用のものから先に使い、共用（any）は足りない分だけに回す。
 * `tuners`は全録用（role = timeshift）に絞って渡す。
 *
 * @param channels 全録する局
 * @param tuners 割り当て先の候補（全録用のチューナー）
 * @param pinned 今の割り当て。まだ成り立つものは維持する
 * @returns 割り当て、足りない電波のまとまり、別のチューナーへ移る電波のまとまり
 */
export function assignTuners(
  channels: readonly AssignableChannel[],
  tuners: readonly AssignableTuner[],
  pinned: readonly PinnedTuner[] = [],
): TunerAssignmentResult {
  const groups = new Map<string, Group>();
  for (const channel of channels) {
    const group = groups.get(channel.transportGroup);
    if (group === undefined) {
      groups.set(channel.transportGroup, {
        transportGroup: channel.transportGroup,
        type: channel.type,
        mirakcServiceIds: [channel.mirakcServiceId],
      });
    } else {
      group.mirakcServiceIds.push(channel.mirakcServiceId);
    }
  }
  const pinnedMap = new Map(pinned.map((p) => [p.transportGroup, p.tunerId]));

  let result = assignGroups([...groups.values()], tuners, pinnedMap);
  // 固定のままでは足りないが、決め直せば足りるときは決め直す（移る電波はmovedで返し、保存前に見せる）
  if (result.shortages.length > 0 && pinnedMap.size > 0) {
    const fresh = assignGroups([...groups.values()], tuners, new Map());
    if (fresh.shortages.length < result.shortages.length) result = fresh;
  }

  const moved = result.assignments
    .filter((a) => {
      const before = pinnedMap.get(a.transportGroup);
      return before !== undefined && before !== a.tunerId;
    })
    .map((a) => a.transportGroup)
    .sort((a, b) => a.localeCompare(b));
  return { ...result, moved };
}
