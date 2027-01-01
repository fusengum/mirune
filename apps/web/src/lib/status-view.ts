/**
 * 全録の状態の画面の見せ方の決まり。
 *
 * 注意のある局だけ行で出し、問題のない局はラベルにする。長い一覧は新しい数件だけ出して、残りをたたむ。副作用はない。
 *
 * @module
 */
/** 確認が必要かどうかの判定に使う、局の状態 */
interface AttentionInput {
  /** 全録する設定か */
  timeshiftEnabled: boolean;
  /** 録画できているか */
  recording: boolean;
  /** 今日のドロップ・エラーの多い番組の情報。なければnull */
  signalToday: unknown;
  /** 変換に失敗した番組の数 */
  convertFailed: number;
  /** DR（放送画質）のまま残す番組のうち、残せなかった（やり直せる）数。省けば0 */
  storeFailed?: number;
}

/**
 * 確認が必要な局か。全録する設定なのに録画が止まっている、今日、ドロップかエラーが多い番組がある、
 * 変換に失敗した番組がある、DR（放送画質）を残せなかった番組がある、のどれか（全録していない局は表に出さないので対象外）
 *
 * @param c 局の状態
 * @returns 確認が必要なら`true`
 */
export function needsAttention(c: AttentionInput): boolean {
  return (
    c.timeshiftEnabled &&
    (!c.recording || c.signalToday !== null || c.convertFailed > 0 || (c.storeFailed ?? 0) > 0)
  );
}

/**
 * 並び順のまま、確認が必要な局と問題のない局に分ける
 *
 * @param channels 局の一覧
 * @returns 確認が必要な局（`attention`）と問題のない局（`normal`）
 */
export function splitByAttention<T extends AttentionInput>(
  channels: readonly T[],
): { attention: T[]; normal: T[] } {
  const attention: T[] = [];
  const normal: T[] = [];
  for (const c of channels) (needsAttention(c) ? attention : normal).push(c);
  return { attention, normal };
}

/** 長い一覧の、最初から出す件数（新しい順の先頭） */
export const RECENT_LIMIT = 5;

/**
 * 新しい順の一覧を、最初から出す分と、「すべて表示」でたたむ残りに分ける
 *
 * @param items 新しい順の一覧
 * @param limit 最初から出す件数
 * @returns 最初から出す分（`shown`）と残り（`rest`）
 */
export function splitRecent<T>(
  items: readonly T[],
  limit: number = RECENT_LIMIT,
): { shown: T[]; rest: T[] } {
  return { shown: items.slice(0, limit), rest: items.slice(limit) };
}

/** 確認が必要な局がないときの文 */
export const ATTENTION_NONE_TEXT = '確認が必要な局はありません。';
/**
 * 確認が必要な局の見出し
 *
 * @param count 局数
 * @returns 見出しの文
 */
export const attentionHeading = (count: number) => `確認が必要な局（${count}局）`;
/**
 * 問題のない局の見出し
 *
 * @param count 局数
 * @returns 見出しの文
 */
export const normalHeading = (count: number) => `問題のない局（${count}局）`;
/** 問題のない局の操作の案内 */
export const NORMAL_HINT = '選択すると詳細を表示します';
/** 問題のない局のグループのラベル */
export const NORMAL_GROUP_LABEL = '問題のない局';

/** 一覧を広げるボタンの文言 */
export const SHOW_ALL_LABEL = 'すべて表示';
/** 一覧をたたむボタンの文言 */
export const SHOW_ALL_CLOSE_LABEL = '新しい分のみ表示';
/**
 * 残りの件数の文
 *
 * @param count 残りの件数
 * @returns 文
 */
export const showAllRestText = (count: number) => `残り${count}件`;

/** 変換に失敗した番組の折りたたみの見出し */
export const FAILURES_FOLD_TITLE = '変換に失敗した番組';
/**
 * 変換に失敗した番組の件数の文
 *
 * @param count 件数
 * @returns 文
 */
export const failuresSummary = (count: number) => `${count}本`;

/** 停止・再開の記録の折りたたみの見出し */
export const HISTORY_FOLD_TITLE = '全録の停止・再開の記録';
/** 停止・再開の記録がないときの文 */
export const HISTORY_EMPTY_TEXT = '停止や再開の記録はありません。';
/**
 * たたんだ行の要約。記録の件数と、いちばん新しい記録（日時と題）
 *
 * @param count 記録の件数
 * @param latest いちばん新しい記録（なければnull）
 * @returns 要約の文
 */
export function historySummary(count: number, latest: { at: string; title: string } | null) {
  return latest === null ? '記録はありません' : `${count}件・最新 ${latest.at} ${latest.title}`;
}

/** 保存先の空きの折りたたみの見出し */
export const STORAGE_FOLD_TITLE = '保存先の空き';
/**
 * たたんだ行の要約。空きが少ない保存先があれば、その数を添える
 *
 * @param count 保存先の数
 * @param lowCount 空きが少ない保存先の数
 * @returns 要約の文
 */
export function storageSummary(count: number, lowCount: number): string {
  if (count === 0) return '保存先が登録されていません';
  return lowCount > 0 ? `${count}か所・空きが少ない保存先が${lowCount}つあります` : `${count}か所`;
}
