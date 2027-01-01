/**
 * 毎回予約の規則の照合。副作用のない関数のみ。
 *
 * キーワードは検索・番組ごとのルールと同じ正規化（NFKC・小文字）で、番組名・説明・詳しい内容（programs.search_text）への部分一致。
 *
 * @see docs/design/reservation.md §4
 * @module
 */
import { normalizeKeyword } from './quality-rules';

/** 規則の展開で、開始がこれより先の番組だけを対象にする（直前の番組は登録が間に合わない） */
export const RULE_EXPAND_LEAD_MS = 15 * 60_000;

/** キーワードの規則の条件 */
export interface RuleKeywordCondition {
  /** キーワード */
  keyword: string;
  /** 対象の局。nullなら全局 */
  channelId: number | null;
  /** 対象のジャンルの大分類。nullなら全ジャンル */
  genreLv1: number | null;
}

/** 規則の照合に使う番組の情報 */
export interface RuleProgramInfo {
  /** 局 */
  channelId: number;
  /** 開始の時刻 */
  startAt: Date;
  /** 検索用の文字列（programs.search_text。正規化済み） */
  searchText: string;
  /** ジャンル */
  genres: readonly { lv1: number }[];
}

/**
 * キーワードの規則が番組に当たるか。空のキーワードは当たらない
 *
 * @param rule 規則の条件
 * @param program 番組の情報
 * @returns 当たればtrue
 */
export function keywordRuleMatches(rule: RuleKeywordCondition, program: RuleProgramInfo): boolean {
  const needle = normalizeKeyword(rule.keyword);
  if (needle === '') return false;
  if (rule.channelId !== null && rule.channelId !== program.channelId) return false;
  if (rule.genreLv1 !== null && !program.genres.some((g) => g.lv1 === rule.genreLv1)) return false;
  return program.searchText.includes(needle);
}

/**
 * 地デジのサブチャンネル（service_idの下位3ビットが0でない）の主チャンネルのservice_id。
 * 主チャンネルならそのまま。キーワードの規則がサブチャンネルの同じ番組に当たったとき、主チャンネルのみを予約する
 *
 * @param serviceId service_id
 * @returns 主チャンネルのservice_id
 */
export const mainServiceIdOf = (serviceId: number): number => serviceId & ~0b111;

/**
 * 地デジのサブチャンネルのservice_idか
 *
 * @param serviceId service_id
 * @returns サブチャンネルならtrue
 */
export const isSubServiceId = (serviceId: number): boolean => (serviceId & 0b111) !== 0;

/**
 * サブチャンネルの番組が、主チャンネルの同じ時刻・同じ名前の番組の再送か（主チャンネルの番組の名前と開始の並びから判定）。
 * 再送なら予約しない（主チャンネルのほうを予約する）
 *
 * @param program サブチャンネルの番組
 * @param mainPrograms 主チャンネルの番組
 * @returns 再送ならtrue
 */
export function isSimulcastOnSub(
  program: { name: string; startAt: Date },
  mainPrograms: readonly { name: string; startAt: Date }[],
): boolean {
  const name = program.name.trim();
  return mainPrograms.some(
    (main) => main.startAt.getTime() === program.startAt.getTime() && main.name.trim() === name,
  );
}

/**
 * 規則の説明（一覧・確認の文）に使う、キーワードの規則の条件の名前の並び
 *
 * @param input キーワードと、局・ジャンルの名前（指定がなければnull）
 * @returns 「キーワード」・局・ジャンルを`・`でつないだ文字列
 */
export function describeKeywordRule(input: {
  keyword: string;
  channelName: string | null;
  genreName: string | null;
}): string {
  const parts = [`「${input.keyword}」`];
  if (input.channelName !== null) parts.push(input.channelName);
  if (input.genreName !== null) parts.push(input.genreName);
  return parts.join('・');
}
