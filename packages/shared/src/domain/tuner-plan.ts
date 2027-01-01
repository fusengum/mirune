/**
 * チューナーの用途の割り当てを検証する。
 *
 * 副作用のない関数で、設定画面（ブラウザ）と保存のAPI（サーバー）と初期設定ウィザードが同じ判定を使う。
 * 言葉（画面に出す文）はここでは作らず、構造だけを返す（文は`apps/web/src/lib/settings-messages.ts`）。
 *
 * @see docs/design/settings-rethink.md §6
 * @module
 */

import {
  type AssignableChannel,
  type AssignableTuner,
  type PinnedTuner,
  type TunerAssignmentResult,
  type TunerBand,
  assignTuners,
} from './assign-tuners';

/** チューナーの用途。全録（timeshift）、予約・視聴（reserve）、使わない（unused） */
export type TunerRole = 'timeshift' | 'reserve' | 'unused';

/** 割り当ての検証にかけるチューナー */
export interface PlanTuner extends AssignableTuner {
  /** 割り当てる用途 */
  role: TunerRole;
}

/** 割り当ての検証にかける局 */
export interface PlanChannel extends AssignableChannel {
  /** 局のID */
  id: number;
  /** 局の名前 */
  name: string;
  /** 全録するか */
  timeshiftEnabled: boolean;
}

/** {@link planTuners}への入力 */
export interface TunerPlanInput {
  /** チューナーと、割り当てる用途 */
  tuners: readonly PlanTuner[];
  /** 局 */
  channels: readonly PlanChannel[];
  /** 予約・視聴用に最低限残す台数（地デジ／BS・CS）。0なら求めない */
  minReserve?: { gr: number; bsCs: number };
  /** 今反映されている全録の割り当て。設定を作るときと同じ割り当てを出すために渡す（assignTuners） */
  pinned?: readonly PinnedTuner[];
}

/** 受信できる放送ごとのチューナーの台数 */
export interface BandCount {
  /** 地デジ専用 */
  gr: number;
  /** BS・CS専用 */
  bsCs: number;
  /** どちらも受けられる（共用） */
  any: number;
}

/** 割り当ての問題1件 */
export interface TunerPlanIssue {
  /** 全録用が足りない（timeshift_shortage）か、予約・視聴用が足りない（reserve_shortage） */
  kind: 'timeshift_shortage' | 'reserve_shortage';
  /** 足りない台数 */
  shortage: number;
  /** 足りない電波のまとまりの局名（全録の不足のときのみ） */
  channelNames: string[];
}

/** 割り当ての検証の結果 */
export interface TunerPlan {
  /** 全録する局の割り当て（足りない分はshortages） */
  assignment: TunerAssignmentResult;
  /** 全録する電波のまとまりの数（地デジ／BS・CS） */
  needed: { gr: number; bsCs: number };
  /** 全録用のチューナーの台数 */
  timeshift: BandCount;
  /** 予約・視聴用のチューナーの台数 */
  reserve: BandCount;
  /** 使わないチューナーの台数 */
  unused: number;
  /** 全録用で余る台数（予約・視聴用に回せる） */
  timeshiftSpare: number;
  /** 見つかった問題 */
  issues: TunerPlanIssue[];
  /** issuesが空なら保存できる */
  ok: boolean;
}

const emptyCount = (): BandCount => ({ gr: 0, bsCs: 0, any: 0 });

const bandKey = (band: TunerBand): keyof BandCount => (band === 'bs_cs' ? 'bsCs' : band);

/**
 * 専用で足りない分を共用で埋めたうえで、まだ足りない台数を求める。
 *
 * @param need 必要な台数（地デジ／BS・CS）
 * @param have 今ある台数
 * @returns 足りない台数
 */
function shortageOf(need: { gr: number; bsCs: number }, have: BandCount): number {
  const grShort = Math.max(0, need.gr - have.gr);
  const bsShort = Math.max(0, need.bsCs - have.bsCs);
  return Math.max(0, grShort + bsShort - have.any);
}

/**
 * チューナーの用途の割り当てを検証する。
 *
 * @param input 検証の入力
 * @returns 割り当てと、足りない台数などの問題
 */
export function planTuners(input: TunerPlanInput): TunerPlan {
  const timeshift = emptyCount();
  const reserve = emptyCount();
  let unused = 0;
  for (const tuner of input.tuners) {
    if (tuner.role === 'timeshift') timeshift[bandKey(tuner.band)] += 1;
    else if (tuner.role === 'reserve') reserve[bandKey(tuner.band)] += 1;
    else unused += 1;
  }

  const enabled = input.channels.filter((channel) => channel.timeshiftEnabled);
  const groups = new Map<string, PlanChannel['type']>();
  for (const channel of enabled) groups.set(channel.transportGroup, channel.type);
  const needed = { gr: 0, bsCs: 0 };
  for (const type of groups.values()) {
    if (type === 'GR') needed.gr += 1;
    else needed.bsCs += 1;
  }

  const assignment = assignTuners(
    enabled,
    input.tuners.filter((tuner) => tuner.role === 'timeshift'),
    input.pinned ?? [],
  );

  const issues: TunerPlanIssue[] = [];
  const timeshiftShortage = shortageOf(needed, timeshift);
  if (assignment.shortages.length > 0) {
    const names = new Set<string>();
    for (const shortage of assignment.shortages) {
      for (const channel of enabled) {
        if (channel.transportGroup === shortage.transportGroup) names.add(channel.name);
      }
    }
    issues.push({
      kind: 'timeshift_shortage',
      shortage: Math.max(timeshiftShortage, assignment.shortages.length),
      channelNames: [...names],
    });
  }
  const minReserve = input.minReserve ?? { gr: 0, bsCs: 0 };
  const reserveShortage = shortageOf(minReserve, reserve);
  if (reserveShortage > 0) {
    issues.push({ kind: 'reserve_shortage', shortage: reserveShortage, channelNames: [] });
  }

  const timeshiftTotal = timeshift.gr + timeshift.bsCs + timeshift.any;
  return {
    assignment,
    needed,
    timeshift,
    reserve,
    unused,
    timeshiftSpare: Math.max(0, timeshiftTotal - (needed.gr + needed.bsCs)),
    issues,
    ok: issues.length === 0,
  };
}
