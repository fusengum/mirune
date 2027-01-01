/**
 * 番組ごとの変換するかの判断（時間帯、ルール、プロファイル）と、変換の優先度。副作用なし。
 *
 * @see docs/design/convert-rules.md §1.2
 * @see docs/design/skeleton.md §4.3
 * @module
 */
import type { QualityTier } from './profiles';
import { normalizeKeyword } from './quality-rules';
import { jstHourOf, startOfJstHour } from './jst';

const HOUR_MS = 3_600_000;
/** 残す時間帯は日本時間で数える。時間帯に1分以上重なれば、その時間帯に入っているものとする */
const MIN_OVERLAP_MS = 60_000;
/** これより短い記録は変換しない（再起動の直後に残る数秒のかけら） */
export const MIN_CONVERT_DURATION_MS = 5_000;

/**
 * keep_hours_mask（bit0 = 0時台）の、選ばれた時間帯に [startMs, endMs) が1分以上重なるか。
 *
 * @param mask keep_hours_mask（24ビット）
 * @param startMs 始まり（UNIXミリ秒）
 * @param endMs 終わり（UNIXミリ秒）
 * @returns 重なればtrue
 */
export function overlapsKeepHours(mask: number, startMs: number, endMs: number): boolean {
  for (let slot = startOfJstHour(startMs).getTime(); slot < endMs; slot += HOUR_MS) {
    const overlap = Math.min(endMs, slot + HOUR_MS) - Math.max(startMs, slot);
    const hour = jstHourOf(slot);
    if (overlap >= MIN_OVERLAP_MS && (mask & (1 << hour)) !== 0) return true;
  }
  return false;
}

/** 変換の判断に使う番組の情報 */
export interface ConversionProgram {
  /** 番組名 */
  name: string;
  /** 番組の説明。なければnull */
  description: string | null;
  /** 放送の始まり */
  startAt: Date;
  /** 放送の終わり */
  endAt: Date;
  /** 番組のジャンル（大分類） */
  genres: { lv1: number }[];
  /**
   * 検索用の文字列（programs.search_text。番組名・説明・詳しい内容をNFKC・小文字にしたもの）。
   * あれば、キーワードの当て方を検索とそろえるのにそのまま使う。なければ番組名と説明から作る
   */
  searchText?: string | null;
}

/** ルールの照合に使う番組の情報 */
export type RuleProgram = Pick<ConversionProgram, 'name' | 'description' | 'genres' | 'searchText'>;

/** 変換の判断に使う局の設定 */
export interface ConversionChannel {
  /** 局のid */
  id: number;
  /** 残す時間帯（24ビット。bit0 = 0時台） */
  keepHoursMask: number;
  /** 局の既定の画質 */
  quality: QualityTier;
  /** 局の既定のプロファイルのid。なければnull */
  defaultProfileId: number | null;
}

/** 番組ごとのルール */
export interface ConversionRule {
  /** 優先度。小さいほど先に当てる */
  priority: number;
  /** 有効か */
  enabled: boolean;
  /** 条件の種類。keyword：キーワード、genre：ジャンル */
  matchKind: 'keyword' | 'genre';
  /** キーワード、またはジャンルの大分類の番号 */
  pattern: string;
  /** 対象の局のid。nullならすべての局 */
  channelId: number | null;
  /** 当たった番組の画質。nullなら変えない */
  quality: QualityTier | null;
  /** 当たった番組のプロファイルのid。nullなら変えない */
  profileId: number | null;
  /** 変換版の保持期間（日）。nullなら局の既定のまま */
  retentionDays?: number | null;
  /** 当たった番組を自動で残す */
  autoKeep?: boolean;
  /** 当たった番組を変換しない（DRのみ）。画質と変換の設定の選択肢の「変換しない」 */
  skipConvert?: boolean;
  /**
   * ルールを作った（自動で残すを付けた）時刻。自動で残すは、これより後に放送が終わった番組のみに効く。
   * 渡さなければ時刻で絞らない
   */
  createdAt?: Date;
}

/** 変換のプロファイル */
export interface ConversionProfile {
  /** プロファイルのid */
  id: number;
  /** 対象のジャンル（大分類）。空なら、どのジャンルにも当たらない番組の既定 */
  genreLv1: number[];
  /** 並び順。小さいほど先に当てる */
  sortOrder: number;
}

/** 変換の判断の入力 */
export interface ConversionInput {
  /** 番組 */
  program: ConversionProgram;
  /** 番組の局 */
  channel: ConversionChannel;
  /** 切り出す記録の長さ */
  recordDurationMs: number;
  /** 番組ごとのルール */
  rules: readonly ConversionRule[];
  /** 変換のプロファイル */
  profiles: readonly ConversionProfile[];
  /** 保存した番組（keepsにある） */
  kept: boolean;
  /** 番組の残し方（store.mode）。省けば変換して残す */
  storeMode?: StoreMode;
}

/** 番組の残し方：変換して残す（convert）、DR（放送画質）のまま残す（dr）。docs/design/dr-store.md */
export type StoreMode = 'convert' | 'dr';

/** 変換するかの判断。変換しないときは理由を持つ */
export type ConversionDecision =
  | { convert: true; quality: QualityTier; profileId: number }
  | {
      convert: false;
      reason: 'too_short' | 'outside_hours' | 'no_profile' | 'rule_skip' | 'dr_store';
    };

/**
 * 保存の対象の番組か。変換する番組と、DRのまま残す設定で番組の終わりにコピーする番組（dr_store）が対象になる。
 *
 * @param decision 変換するかの判断
 * @returns 対象ならtrue
 */
export const isStoreTarget = (decision: ConversionDecision): boolean =>
  decision.convert || decision.reason === 'dr_store';

/**
 * ルールの条件（キーワード／ジャンルと局）が番組に当たるか。有効かどうかは見ない（画面の「当たる番組」の数にも使う）。
 * キーワードは検索と同じく、番組名・説明・詳しい内容をNFKC・小文字にしたものへの部分一致。
 *
 * @param rule ルールの条件
 * @param program 照合する番組
 * @param channelId 番組の局のid
 * @returns 当たればtrue
 */
export function ruleConditionMatches(
  rule: Pick<ConversionRule, 'matchKind' | 'pattern' | 'channelId'>,
  program: RuleProgram,
  channelId: number,
): boolean {
  if (rule.channelId !== null && rule.channelId !== channelId) return false;
  if (rule.matchKind === 'genre') {
    return program.genres.some((genre) => String(genre.lv1) === rule.pattern.trim());
  }
  const needle = normalizeKeyword(rule.pattern);
  if (needle === '') return false;
  const haystack =
    program.searchText ?? normalizeKeyword(`${program.name}\n${program.description ?? ''}`);
  return haystack.includes(needle);
}

function ruleMatches(rule: ConversionRule, program: RuleProgram, channelId: number): boolean {
  return rule.enabled && ruleConditionMatches(rule, program, channelId);
}

/**
 * 番組に当たる有効なルールを、優先度の高い順（priorityの小さい順）に返す。
 *
 * @param rules ルール
 * @param program 照合する番組
 * @param channelId 番組の局のid
 * @returns 当たったルール
 */
export function matchRules(
  rules: readonly ConversionRule[],
  program: RuleProgram,
  channelId: number,
): ConversionRule[] {
  return [...rules]
    .sort((a, b) => a.priority - b.priority)
    .filter((rule) => ruleMatches(rule, program, channelId));
}

/**
 * 変換版の保持期間（日）を決める。当たったルールのうち、保持期間を持つ最も優先度の高いものが勝つ。
 * なければ局の既定にする。
 *
 * @param rules ルール
 * @param program 番組
 * @param channel 番組の局のidと、既定の保持期間（日）
 * @returns 保持期間（日）
 */
export function resolveRetentionDays(
  rules: readonly ConversionRule[],
  program: RuleProgram,
  channel: { id: number; retentionDays: number },
): number {
  const rule = matchRules(rules, program, channel.id).find(
    (r) => r.retentionDays !== null && r.retentionDays !== undefined,
  );
  return rule?.retentionDays ?? channel.retentionDays;
}

/**
 * 当たったルールのどれかが「自動で残す」ならtrue。ルールを作った時刻（createdAt）より前に放送が終わった番組には効かせない
 * （ルールを足したとき、過去の番組がまとめて残ってディスクを使うのを防ぐ。「毎回残す」と同じ）。
 * 番組の終わりの時刻（endAt）を渡さなければ、時刻では絞らない。
 *
 * @param rules ルール
 * @param program 番組。`endAt`は番組の終わりの時刻
 * @param channelId 番組の局のid
 * @returns 自動で残すならtrue
 */
export function resolveAutoKeep(
  rules: readonly ConversionRule[],
  program: RuleProgram & { endAt?: Date },
  channelId: number,
): boolean {
  return matchRules(rules, program, channelId).some(
    (r) =>
      r.autoKeep === true &&
      (r.createdAt === undefined ||
        program.endAt === undefined ||
        program.endAt.getTime() >= r.createdAt.getTime()),
  );
}

/**
 * 変換するか、するなら画質とプロファイルを決める。
 * 時間帯の外の番組は変換しない（保存した番組は時間帯に関わらず変換する）。
 * 画質とプロファイルは「キーワードのルール → ジャンル → チャンネルの既定」の順。
 *
 * @param input 番組、局、ルール、プロファイル
 * @returns 判断。変換しないときは理由
 */
export function decideConversion(input: ConversionInput): ConversionDecision {
  const { program, channel } = input;
  // 変換しないルールは、画質・変換の設定を決めるルールの1つ。当たったうち優先度の最も高いものが「変換しない」なら変換しない
  const matched = matchRules(input.rules, program, channel.id);
  const drStore = input.storeMode === 'dr';
  // DRのまま残す間は「変換しない」ルールを効かせず、ほかの番組と同じく保持期間まで残す
  if (
    !drStore &&
    matched.find((rule) => rule.skipConvert === true || rule.profileId !== null)?.skipConvert
  ) {
    return { convert: false, reason: 'rule_skip' };
  }
  if (input.recordDurationMs < MIN_CONVERT_DURATION_MS) {
    return { convert: false, reason: 'too_short' };
  }
  if (
    !input.kept &&
    !overlapsKeepHours(channel.keepHoursMask, program.startAt.getTime(), program.endAt.getTime())
  ) {
    return { convert: false, reason: 'outside_hours' };
  }

  // DRのまま残す番組は、画質と変換の設定を決めない（変換しない）
  if (drStore) return { convert: false, reason: 'dr_store' };

  const quality = matched.find((rule) => rule.quality !== null)?.quality ?? channel.quality;

  const byRule = matched.find((rule) => rule.profileId !== null)?.profileId ?? null;
  const profiles = [...input.profiles].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
  const byGenre =
    program.genres
      .map((genre) => profiles.find((profile) => profile.genreLv1.includes(genre.lv1))?.id)
      .find((profileId) => profileId !== undefined) ?? null;
  const fallback = profiles.find((profile) => profile.genreLv1.length === 0)?.id ?? null;
  const profileId = byRule ?? byGenre ?? channel.defaultProfileId ?? fallback;
  if (profileId === null) return { convert: false, reason: 'no_profile' };

  return { convert: true, quality, profileId };
}

const URGENT_WITHIN_MS = 6 * HOUR_MS;
const SOON_WITHIN_MS = 12 * HOUR_MS;
/** 古い順に並べるための、経過時間の上限（保持期間の最長の目安） */
const MAX_AGE_HOURS = 24 * 14;

/** 変換の優先度の入力 */
export interface PriorityInput {
  /** 保存済み（残した番組）か */
  kept: boolean;
  /** 放送画質が上書きされる見込みの時刻。分からなければnull */
  estimatedOverwriteAt: Date | null;
  /** 記録が終わった時刻。分からなければnull */
  recordedTo: Date | null;
  /** 現在時刻 */
  now: Date;
}

/**
 * 変換の優先度。小さいほど先（BullMQのpriority。0は優先度なしで最も先に処理される）。
 * 保存済み0、上書きまで6時間未満1、12時間未満2。それ以外は古い番組ほど先で、
 * 10以上の値にする。
 *
 * @param input 保存済みか、上書きの見込み、記録の終わり、現在時刻
 * @returns 優先度
 */
export function computePriority({
  kept,
  estimatedOverwriteAt,
  recordedTo,
  now,
}: PriorityInput): number {
  if (kept) return 0;
  if (estimatedOverwriteAt !== null) {
    const remaining = estimatedOverwriteAt.getTime() - now.getTime();
    if (remaining < URGENT_WITHIN_MS) return 1;
    if (remaining < SOON_WITHIN_MS) return 2;
  }
  const ageHours =
    recordedTo === null ? 0 : Math.max(0, (now.getTime() - recordedTo.getTime()) / HOUR_MS);
  return 10 + MAX_AGE_HOURS - Math.min(MAX_AGE_HOURS, Math.floor(ageHours));
}

/** 全録から外した局の録画の優先度の入力 */
export interface DetachedPriorityInput {
  /** 保存済み（残した番組）か */
  kept: boolean;
  /** リング（orphan/）を削除する時期（program_media.expires_at）。分からなければnull */
  expiresAt: Date | null;
  /** 現在時刻 */
  now: Date;
}

/**
 * 全録から外した局の録画の変換（convert-ring）の優先度。小さいほど先。保存済み（残した番組）は0、それ以外は
 * リングを削除するまでの残り時間（時間）+ 1なので、期限が近いものが先になる（1時間ごとに1つずつ）。
 * 期限が過ぎたもの・分からないものは、残りが0時間のものと同じ（1）。外した局の録画はすべて急ぎなので、
 * 上書きまでの時間でconvertとconvert-urgentに分ける決め方（computePriority）は使わない。
 *
 * @param input 保存済みか、リングを削除する時期、現在時刻
 * @returns 優先度
 */
export function computeDetachedPriority({ kept, expiresAt, now }: DetachedPriorityInput): number {
  if (kept) return 0;
  if (expiresAt === null) return 1;
  const remainingHours = Math.floor((expiresAt.getTime() - now.getTime()) / HOUR_MS);
  return 1 + Math.min(MAX_AGE_HOURS, Math.max(0, remainingHours));
}

/**
 * convert-urgentに移すべき優先度か。保存済みか、上書きまで6時間未満なら移す。
 *
 * @param priority 変換の優先度
 * @returns 移すべきならtrue
 */
export const isUrgentPriority = (priority: number): boolean => priority <= 1;
