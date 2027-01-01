/**
 * 「おすすめ・よく視聴する番組」の画面（ホームのおすすめ、すべてを表示、気になるキーワード、おすすめに表示しない番組）の文言。
 *
 * 副作用なし。今視聴できる番組は「再生できる番組」と書く。
 *
 * @see docs/design/ui-wording.md
 * @see docs/design/recommendations.md §9.1
 * @module
 */

import { genreMajorName } from '@mirune/shared/domain';

/** 項目のあいだの全角の空白 */
export const GAP = '\u3000';

export const RECOMMEND_TITLE = 'おすすめ・よく視聴する番組';
export const RECOMMEND_HREF = '/recommendations';
export const RECOMMEND_HOME_NOTE = '好みに合う番組と、よく視聴するシリーズ';
export const PICK_TITLE = 'おすすめ';
export const KEYWORD_TITLE = 'キーワードに一致';
export const SHOW_ALL = 'すべてを表示';
export const BACK_TO_RECOMMEND = 'おすすめ・よく視聴する番組へ戻る';

export const FEW_RECORDS_NOTE = '視聴した番組が増えると、好みに合わせて選択します。';
export const NO_PLAYABLE_TEXT =
  '再生できる番組がありません。全録や予約で録画されると、ここに表示されます。';
export const PICK_EMPTY_TEXT = 'おすすめできる番組は、現在ありません。';
export const FREQUENT_EMPTY_TEXT =
  'よく視聴するシリーズは、まだありません。同じシリーズを何回か視聴すると、ここに表示されます。';
export const KEYWORD_NONE_TEXT =
  '気になるキーワードを追加すると、番組情報と字幕から検索して、ここに表示します。';
export const KEYWORD_NO_MATCH_TEXT = 'キーワードに一致する番組は、現在ありません。';
export const KEYWORD_EDIT = 'キーワードを編集';
export const KEYWORD_ADD_FIRST = 'キーワードを追加';

export const KEYWORDS_TITLE = '気になるキーワード';
export const KEYWORDS_LEAD =
  '番組情報と字幕から検索して、再生できる番組を「キーワードに一致」に表示します。自分のおすすめにのみ使用します。予約や残す操作は行いません。';
export const KEYWORDS_EXAMPLE = '例：好きな食べ物、地名、人の名前。';
export const KEYWORD_PLACEHOLDER = 'キーワードを入力';
export const KEYWORD_ADD = '追加';
export const KEYWORD_EDIT_BUTTON = '編集';
export const KEYWORD_DELETE = '削除';
export const KEYWORD_SAVE = '変更する';
export const KEYWORD_CANCEL = '取り消す';
export const KEYWORD_NO_MATCH_ROW = '一致する番組は、現在ありません';
export const CLOSE = '閉じる';
export const UNDO = '取り消す';

export const KEYWORD_MAX_LENGTH = 40;
export const KEYWORD_LIMIT = 20;

/** キーワードのAPIの`error`のコードごとの、画面に出す文言 */
export const keywordMessages = {
  empty: 'キーワードを入力してください。',
  too_long: `キーワードは${KEYWORD_MAX_LENGTH}文字までです。`,
  duplicate: '同じキーワードがすでにあります。',
  limit: `キーワードは${KEYWORD_LIMIT}個までです。`,
  not_found: 'このキーワードが見つかりませんでした。ページを再読み込みしてください。',
  failed: '操作を完了できませんでした。しばらくしてから、もう一度お試しください。',
} as const;

/**
 * キーワードのAPIの`error`のコードを、画面に出す文言にする。
 *
 * @param code APIの応答の`error`の値
 * @returns 文言。未知のコードや文字列でない値は`failed`の文言
 */
export const keywordMessageFor = (code: unknown): string =>
  typeof code === 'string' && code in keywordMessages
    ? keywordMessages[code as keyof typeof keywordMessages]
    : keywordMessages.failed;

/**
 * キーワードを削除したあとの通知の文。
 *
 * @param keyword 削除したキーワード
 * @returns 通知の文
 */
export const keywordDeletedText = (keyword: string): string => `「${keyword}」を削除しました。`;
/**
 * キーワードに一致する、再生できる番組の本数の表示。
 *
 * @param n 本数
 * @returns 表示の文
 */
export const keywordCount = (n: number): string => `再生できる番組${n}本`;

export const SERIES_RESUME = '続きから視聴';
export const SERIES_ALL_WATCHED = '視聴済み';
export const SERIES_LOAD_FAILED =
  '回の一覧の読み込みに失敗しました。しばらくしてから、もう一度お試しください。';
/**
 * シリーズの話数の表示。
 *
 * @param n 話数
 * @returns 表示の文
 */
export const episodeCount = (n: number): string => `${n}話`;
/**
 * シリーズの回の一覧（シート）の見出しの下の一文。
 *
 * @param meta 局名など、シリーズの補足
 * @param n 再生できる回の本数
 * @returns 一文
 */
export const seriesSheetLead = (meta: string, n: number): string =>
  `${meta}${GAP}再生できる回${n}本`;
/**
 * 「続きから視聴」のボタンの読み上げ用ラベル。
 *
 * @param title 続きの回のタイトル
 * @returns ラベル
 */
export const resumeLabel = (title: string): string => `${SERIES_RESUME}（${title}）`;

export const MORE_ACTIONS = 'その他の操作';
export const MENU_ALWAYS_KEEP = '毎回残す';
export const MENU_ALWAYS_KEEP_OFF = '毎回残すのをやめる';
export const MENU_DETAIL = '番組の詳細';
export const MENU_HIDE = 'おすすめに表示しない';

/** 「おすすめに表示しない番組」の画面（`docs/design/recommendations.md §9.2`） */
export const HIDDEN_TITLE = 'おすすめに表示しない番組';
export const HIDDEN_LEAD =
  'ここにある番組は、おすすめに表示されません。番組表、録画一覧、検索、「キーワードに一致」には表示されます。';
export const HIDDEN_RESTORE = 'おすすめに戻す';
export const HIDDEN_SERIES = 'シリーズ';
/**
 * 「おすすめに表示しない番組」へのリンクの文字。
 *
 * @param n 表示しないようにした番組の数
 * @returns リンクの文字
 */
export const hiddenLink = (n: number): string => `${HIDDEN_TITLE}（${n}）`;
/**
 * おすすめに表示しないようにしたあとの通知の文。
 *
 * @param name 番組またはシリーズの名前
 * @returns 通知の文
 */
export const hiddenToast = (name: string): string =>
  `「${name}」を、おすすめに表示しないようにしました。`;
/**
 * 「おすすめに表示しない番組」の行の補足。シリーズなら「シリーズ」を添える。
 *
 * @param channelName 局名
 * @param isSeries シリーズ単位で表示しないようにしているか
 * @returns 補足の文字
 */
export const hiddenMeta = (channelName: string, isSeries: boolean): string =>
  isSeries ? `${channelName}${GAP}${HIDDEN_SERIES}` : channelName;
export const HIDDEN_FAILED =
  '操作を完了できませんでした。しばらくしてから、もう一度お試しください。';

/**
 * 「おすすめ」の「すべてを表示」の画面の、見出しの下の一文。
 *
 * @param n 表示する本数の上限
 * @returns 一文
 */
export const pickAllLead = (n: number): string =>
  `再生できる番組から、好みに合いそうな順に${n}本まで表示します。`;

/**
 * 「よく視聴する」の段の題。大分類の名前を添える。画面に出さない分類（予備・拡張）は「よく視聴する番組」にする。
 *
 * @param major ジャンルの大分類の番号
 * @returns 段の題
 */
export function frequentTitle(major: number): string {
  const name = genreMajorName(major);
  return name === null ? 'よく視聴する番組' : `よく視聴する${name}`;
}

/**
 * 「キーワードに一致」の行の説明の頭。字幕に出た回数、なければ番組情報にする。
 *
 * @param keyword 一致したキーワード
 * @param captionCount 字幕に出た回数
 * @returns 説明の頭の文字
 */
export function keywordNote(keyword: string, captionCount: number): string {
  return captionCount > 0 ? `「${keyword}」字幕${captionCount}回` : `「${keyword}」番組情報`;
}

/** キーワードの入力の検査結果。成功なら整えたキーワード、失敗ならエラーのコード */
export type KeywordCheck =
  { ok: true; keyword: string } | { ok: false; error: 'empty' | 'too_long' };

/**
 * 入力されたキーワードを整える（前後の空白を除き、連続する空白を1つにする）。長さは文字数で数える。
 *
 * @param raw 入力された値
 * @returns 検査結果
 */
export function checkKeyword(raw: unknown): KeywordCheck {
  const keyword = typeof raw === 'string' ? raw.replace(/[\s\u3000]+/gu, ' ').trim() : '';
  if (keyword === '') return { ok: false, error: 'empty' };
  if (Array.from(keyword).length > KEYWORD_MAX_LENGTH) return { ok: false, error: 'too_long' };
  return { ok: true, keyword };
}

/** 「すべてを表示」の区分のキー（URLの`/recommendations/<section>`）。`pick`、`keywords`、`liked`、`frequent-<大分類>` */
export type RecommendSection = 'pick' | 'keywords' | 'liked' | `frequent-${number}`;

/**
 * 行の「…」の「番組の詳細」の先。今のおすすめの画面の上に詳細を開く（閉じると`program`だけを外して戻る）。
 *
 * @param pathname 今の画面のパス
 * @param programId 番組のID
 * @returns 詳細を開くURL
 */
export function recommendDetailHref(pathname: string, programId: number): string {
  return `${pathname}?program=${programId}`;
}

/**
 * URLの区分の値を解釈する。
 *
 * @param value URLの`<section>`の値
 * @returns 区分。不正な値はnull
 */
export function parseSection(value: string): RecommendSection | null {
  if (value === 'pick' || value === 'keywords' || value === 'liked') return value;
  const match = /^frequent-(\d{1,2})$/u.exec(value);
  return match === null ? null : `frequent-${Number(match[1])}`;
}
