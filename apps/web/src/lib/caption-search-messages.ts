/**
 * 設定の「字幕検索」の画面と、「処理の状況」の字幕の取り出しの文言。
 *
 * 画面の言葉は docs/design/ui-wording.md に従う。単体テストはcaption-search-messages.test.ts。
 *
 * @see docs/design/caption-search.md §2.6
 * @module
 */

export const CAPTION_SEARCH_TITLE = '字幕検索';
export const CAPTION_SEARCH_LEAD =
  '録画した番組の字幕を抽出して、検索できるようにします。変換が完了した番組と、予約で録画した番組、残した番組が対象です。';

export const CAPTION_GENRES_TITLE = '字幕を抽出するジャンル';
export const CAPTION_GENRES_NOTE =
  '選択したジャンルの番組の字幕を抽出します。ジャンルの情報がない番組は「その他」として扱います。';
export const CAPTION_GENRES_PRESET_ALL = 'すべて選択';
export const CAPTION_GENRES_SAVE_LABEL = '保存';
export const CAPTION_GENRES_SAVING_LABEL = '保存中';
export const CAPTION_GENRES_NONE_TEXT = 'ジャンルを選択していないため、字幕では検索できません。';

const SAVED = '保存しました。';
const REMOVED = '解除したジャンルの番組の字幕は削除され、字幕では検索できなくなります。';
const ADDED = '追加したジャンルの番組の字幕を、新しい番組から順に抽出します。';

/**
 * 保存したあとの知らせを作る。解除したジャンルと追加したジャンルがあれば、それぞれの文を続ける。
 *
 * @param before 保存前に選択していたジャンル（大分類の番号）
 * @param after 保存後に選択しているジャンル（大分類の番号）
 * @returns 知らせの文
 */
export function captionGenresSavedText(
  before: readonly number[],
  after: readonly number[],
): string {
  const removed = before.some((lv1) => !after.includes(lv1));
  const added = after.some((lv1) => !before.includes(lv1));
  return `${SAVED}${removed ? REMOVED : ''}${added ? ADDED : ''}`;
}

/** 「処理の状況」の字幕の取り出し（待ちと実行中の数を1行で表示する）の見出し。 */
export const CAPTION_GROUP_TITLE = '字幕の取り出し';
export const CAPTION_QUEUE_UNREADABLE_TEXT = '字幕の取り出しの状況の読み込みに失敗しました。';

/**
 * 字幕の取り出しの待ちと実行中の件数を1行にする。
 *
 * @param status 待ちの件数と実行中の件数
 * @returns `待ち 3件・実行中 1件`の形式の文
 */
export function captionStatusText(status: { waiting: number; active: number }): string {
  return `待ち ${status.waiting}件・実行中 ${status.active}件`;
}
