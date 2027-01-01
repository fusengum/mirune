/**
 * 全録していない局の番組情報を集められないかを判定する（docs/design/epg-sources.md §2.7）。
 * 副作用のない関数で、初期設定と設定画面が同じ判定を使う。文はapps/web/src/lib/settings-messages.tsで作る。
 *
 * @module
 */

import type { ChannelType, TunerBand } from './assign-tuners';
import type { TunerRole } from './tuner-plan';

/** 番組情報の不足を見る放送の種類（地デジ、BS、CS） */
export type EpgBand = 'gr' | 'bs' | 'cs';

/** 判定に使うチューナー */
export interface EpgGapTuner {
  id: number;
  hostId: number;
  band: TunerBand;
  role: TunerRole;
}

/** 判定に使うマシン */
export interface EpgGapHost {
  id: number;
  kind: 'local' | 'mirakc' | 'mirakurun';
}

/** 番組情報を集めるチューナーがない構成 */
export interface EpgGap {
  band: EpgBand;
  /** local：このマシンの予約・視聴用がない。remote：ネットワーク越しのマシンのチューナーをすべて全録に使用している */
  scope: 'local' | 'remote';
  hostIds: number[];
  /** その放送を受信できるチューナーの本数（対象のマシンのうち最も多いもの）。1本なら残せないので、自動の割り当ては勧めない */
  tuners: number;
}

/** 局の種類ごとの放送の種類。載っていない種類の局は判定しない */
const EPG_BAND: Partial<Record<ChannelType, EpgBand>> = { GR: 'gr', BS: 'bs', CS: 'cs' };

/**
 * mirakcのサービスIDから、ネットワークIDを取り出す（サービスID = ネットワークID × 100000 + サービス番号）。
 *
 * @param mirakcServiceId - mirakcのサービスID
 * @returns ネットワークID
 */
const networkOf = (mirakcServiceId: number): number => Math.floor(mirakcServiceId / 100_000);

const receives = (band: TunerBand, epgBand: EpgBand): boolean =>
  band === 'any' || band === (epgBand === 'gr' ? 'gr' : 'bs_cs');

/**
 * 番組表に載せる局のうち全録していない局がある放送の種類で、その局の番組情報を集められるチューナーがない構成を返す。
 * このマシン：予約・視聴用のチューナーがない（mirakc Bが電波を回れない）。
 * ネットワーク越しのマシン：その放送を受信できるチューナーを、すべて全録に割り当てている（assignedTunerIds。マシン側で空きがない）。
 * ただしMirakurunは、流している電波の番組情報からも番組表を更新する。BS・CSの電波はネットワーク全体の番組情報を運ぶので、
 * 同じネットワークの局を全録していれば、そのネットワークの全録していない局も更新が続く（地デジの電波は自局の分のみ）。
 * shortcut: 局がどのマシンのものかは持っていないので、全録していない局がその放送にあれば、どのマシンも対象にする。局にマシンを持たせたら絞る。
 *
 * @param input - マシン、用途を決めたあとのチューナー、局、全録に割り当てたチューナーのid
 * @returns 放送の種類と、このマシン・ネットワーク越しのマシンの別ごとの不足
 */
export function epgCollectionGaps(input: {
  hosts: readonly EpgGapHost[];
  tuners: readonly EpgGapTuner[];
  channels: readonly { type: ChannelType; timeshiftEnabled: boolean; mirakcServiceId?: number }[];
  assignedTunerIds: ReadonlySet<number>;
}): EpgGap[] {
  const gaps: EpgGap[] = [];
  const timeshiftNetworks = new Set(
    input.channels.flatMap((c) =>
      c.timeshiftEnabled && c.mirakcServiceId !== undefined ? [networkOf(c.mirakcServiceId)] : [],
    ),
  );
  for (const band of ['gr', 'bs', 'cs'] as const) {
    const others = input.channels.filter((c) => EPG_BAND[c.type] === band && !c.timeshiftEnabled);
    if (others.length === 0) continue;
    // Mirakurunが全録の電波から更新を続けられない局が残るか
    const othersOutsideTimeshift =
      band === 'gr' ||
      others.some(
        (c) =>
          c.mirakcServiceId === undefined || !timeshiftNetworks.has(networkOf(c.mirakcServiceId)),
      );
    for (const scope of ['local', 'remote'] as const) {
      const hosts = input.hosts.filter((h) => (h.kind === 'local') === (scope === 'local'));
      const lacking: { id: number; count: number }[] = [];
      for (const host of hosts) {
        const own = input.tuners.filter((t) => t.hostId === host.id && receives(t.band, band));
        if (own.length === 0) continue;
        if (host.kind === 'mirakurun' && !othersOutsideTimeshift) continue;
        const covered =
          scope === 'local'
            ? own.some((t) => t.role === 'reserve')
            : own.some((t) => !input.assignedTunerIds.has(t.id));
        if (!covered) lacking.push({ id: host.id, count: own.length });
      }
      if (lacking.length > 0) {
        gaps.push({
          band,
          scope,
          hostIds: lacking.map((l) => l.id),
          tuners: Math.max(...lacking.map((l) => l.count)),
        });
      }
    }
  }
  return gaps;
}

/**
 * 自動の割り当てが避けられる不足（そのマシンに2本以上あり、1本を残せる）。
 *
 * @param gaps - {@link epgCollectionGaps}の結果
 * @returns 避けられる不足のみ
 */
export const avoidableEpgGaps = (gaps: readonly EpgGap[]): EpgGap[] =>
  gaps.filter((g) => g.tuners >= 2);
