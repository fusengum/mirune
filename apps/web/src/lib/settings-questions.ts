/**
 * 「全録の設定」の3つの問いの、副作用のない部分。
 *
 * 全体の値（DR（放送画質）で視聴できる日数、番組を残す期間、変換後の画質）と、局ごとの値の関係、残す時間帯の近道を扱う。
 * 局の列（`ringDays`、`retentionDays`、`quality`）は今のまま持ち、全体の値は、全録する局の最も多い値から求める
 * （専用の設定は持たない）。
 *
 * @see docs/design/settings-rethink.md §5
 * @module
 */
import type { QualityTier } from '@mirune/shared/domain';
import type { ChannelDraft } from '../components/settings/ChannelRecordingTable';

/** DR（放送画質）で視聴できる日数の選択肢（1.5日と4日は「局ごとに変える」の表のみ） */
export const RING_DAYS_CHOICES = [1, 2, 3, 5, 7] as const;
/** 番組を残す期間の選択肢（21日は「局ごとに変える」の表のみ） */
export const RETENTION_DAYS_CHOICES = [7, 14, 30, 60, 90] as const;

/** 全体の値（局ごとの値の元になる） */
export interface Household {
  /** DR（放送画質）で視聴できる日数 */
  ringDays: number;
  /** 変換後の画質 */
  quality: QualityTier;
  /** 番組を残す期間（日） */
  retentionDays: number;
}

/** 全録する局が1つもないときの全体の値（初期設定の既定と同じ） */
export const DEFAULT_HOUSEHOLD: Household = { ringDays: 2, quality: 'standard', retentionDays: 30 };

/** 全体の値を求める元になる局の値 */
interface ValueChannel {
  timeshiftEnabled: boolean;
  ringDays: number;
  quality: QualityTier;
  retentionDays: number;
}

/**
 * 最も多い値を求める。同数なら、利用者が選択した値（`preferred`）、なければ選択肢の並びで先のもの、なければ先に出たもの。
 *
 * @param values - 値
 * @param fallback - 値がないときの値
 * @param order - 選択肢の並び
 * @param preferred - 利用者が最後に選択した値
 * @returns 最も多い値
 */
function mostCommon<T extends number | string>(
  values: readonly T[],
  fallback: T,
  order: readonly T[],
  preferred?: T,
): T {
  const [first] = values;
  if (first === undefined) return fallback;
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = first;
  for (const [value, count] of counts) {
    const bestCount = counts.get(best) ?? 0;
    const rank = (v: T) => {
      const i = order.indexOf(v);
      return i < 0 ? Number.POSITIVE_INFINITY : i;
    };
    if (count > bestCount) best = value;
    else if (count === bestCount && best !== preferred) {
      if (value === preferred || rank(value) < rank(best)) best = value;
    }
  }
  return best;
}

/**
 * 全体の値：全録する局のうち最も多い値（局がなければ既定）。同数に割れたときは、利用者が最後に選択した値（`preferred`）を選ぶ
 * （違えてある局が残るので、選択した値が同数で負けることがある）
 *
 * @param channels - 局
 * @param preferred - 利用者が最後に選択した値
 * @returns 全体の値
 */
export function householdOf(
  channels: readonly ValueChannel[],
  preferred: Partial<Household> = {},
): Household {
  const enabled = channels.filter((c) => c.timeshiftEnabled);
  return {
    ringDays: mostCommon(
      enabled.map((c) => c.ringDays),
      DEFAULT_HOUSEHOLD.ringDays,
      RING_DAYS_CHOICES,
      preferred.ringDays,
    ),
    quality: mostCommon(
      enabled.map((c) => c.quality),
      DEFAULT_HOUSEHOLD.quality,
      ['standard', 'high', 'long'] as const,
      preferred.quality,
    ),
    retentionDays: mostCommon(
      enabled.map((c) => c.retentionDays),
      DEFAULT_HOUSEHOLD.retentionDays,
      RETENTION_DAYS_CHOICES,
      preferred.retentionDays,
    ),
  };
}

/**
 * 全体の値と違う値にしてある、全録する局（局ごとに別の値にしている局）を選ぶ。
 *
 * @param channels - 局
 * @param household - 全体の値
 * @returns 違う値にしてある局
 */
export function differingChannels<T extends ValueChannel>(
  channels: readonly T[],
  household: Household,
): T[] {
  return channels.filter(
    (c) =>
      c.timeshiftEnabled &&
      (c.ringDays !== household.ringDays ||
        c.quality !== household.quality ||
        c.retentionDays !== household.retentionDays),
  );
}

/**
 * 全体の値を変える：変える前の全体の値と同じだった局にのみ書き、違えてある局は変えない
 * （docs/design/settings-rethink.md §5.2）。全録しない局は書かない（全録をオンにするときに書く）
 *
 * @param drafts - 局ごとの編集中の値（局の番号をキーにしたMap）
 * @param before - 変える前の全体の値
 * @param patch - 変える項目
 * @returns 変えたあとの、局ごとの値
 */
export function applyHousehold(
  drafts: ReadonlyMap<number, ChannelDraft>,
  before: Household,
  patch: Partial<Household>,
): Map<number, ChannelDraft> {
  const next = new Map(drafts);
  for (const [id, draft] of drafts) {
    if (!draft.timeshiftEnabled) continue;
    const patched: ChannelDraft = { ...draft };
    if (patch.ringDays !== undefined && draft.ringDays === before.ringDays) {
      patched.ringDays = patch.ringDays;
    }
    if (patch.quality !== undefined && draft.quality === before.quality) {
      patched.quality = patch.quality;
    }
    if (patch.retentionDays !== undefined && draft.retentionDays === before.retentionDays) {
      patched.retentionDays = patch.retentionDays;
    }
    next.set(id, patched);
  }
  return next;
}

/**
 * 局の全録をオンにする。全体の値を書く（録画先が決まっていなければ、使う録画先を渡す）。
 *
 * @param draft - 局の編集中の値
 * @param household - 全体の値
 * @param ringStorageId - 録画先が決まっていないときに使う録画先の番号
 * @returns オンにした局の値
 */
export function enableChannel(
  draft: ChannelDraft,
  household: Household,
  ringStorageId: number | null,
): ChannelDraft {
  return {
    ...draft,
    timeshiftEnabled: true,
    ringDays: household.ringDays,
    quality: household.quality,
    retentionDays: household.retentionDays,
    ringStorageId: draft.ringStorageId ?? ringStorageId,
  };
}

/* ---------- 残す時間帯の近道 ---------- */

/** 1日中（24ビットすべて） */
export const ALL_HOURS_MASK = 16_777_215;
/** 夜（19時から翌1時＝19〜23時と0時） */
export const NIGHT_HOURS_MASK = (0xf80000 | 0x1) >>> 0;

/** 残す時間帯の近道：すべて、夜、自分で選ぶ */
export type HoursChoice = 'all' | 'night' | 'custom';

/**
 * 全録する局の残す時間帯が、すべて同じ「すべて」「夜」ならその近道を返す。違えば「自分で選ぶ」（局がなければ「すべて」）。
 *
 * @param masks - 全録する局の残す時間帯（24時間のビットマスク）
 * @returns 近道
 */
export function hoursChoiceOf(masks: readonly number[]): HoursChoice {
  if (masks.length === 0 || masks.every((m) => m === ALL_HOURS_MASK)) return 'all';
  if (masks.every((m) => m === NIGHT_HOURS_MASK)) return 'night';
  return 'custom';
}

/**
 * 近道の残す時間帯（ビットマスク）を返す。
 *
 * @param choice - 近道
 * @returns 24時間のビットマスク
 */
export const maskOfChoice = (choice: 'all' | 'night'): number =>
  choice === 'all' ? ALL_HOURS_MASK : NIGHT_HOURS_MASK;

/**
 * 残す時間帯の近道（「すべて」「夜」）を選ぶ：全録する局にのみ書き、外した局の値は変えない。
 * 外した局の録画も期限まで変換し、変換するかどうかは局の残す時間帯で決める（reconcile）ので、
 * 外した局の値を変えると、変換する録画が変わってしまう。
 *
 * @param masks - 局ごとの今の値（編集中）
 * @param enabled - 全録する局の番号
 * @param choice - 選択する近道
 * @returns 変えたあとの、局ごとの値
 */
export function applyHoursChoice(
  masks: ReadonlyMap<number, number>,
  enabled: ReadonlySet<number>,
  choice: 'all' | 'night',
): Map<number, number> {
  const mask = maskOfChoice(choice);
  return new Map([...masks].map(([id, current]) => [id, enabled.has(id) ? mask : current]));
}

/* ---------- 全録する局の注記 ---------- */

/**
 * 局ごとに別の値にしている局の注記を作る（「NHK総合など2局は、局ごとに別の値にしています。」）。
 *
 * @param names - 別の値にしている局の名前
 * @returns 注記。局がなければnull
 */
export function differingNoteText(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  const first = names[0] ?? '';
  return names.length === 1
    ? `${first}は、局ごとに別の値にしています。`
    : `${first}など${names.length}局は、局ごとに別の値にしています。`;
}
