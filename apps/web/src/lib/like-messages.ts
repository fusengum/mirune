/**
 * 「スキ」のボタンと「スキした番組」の画面の文言。
 *
 * ボタンの文字は付けても外しても「スキ」のまま（状態は塗りのハートとaria-pressedで示す）。
 *
 * @see docs/design/ui-wording.md §4
 * @see docs/design/recommendations.md §13
 * @module
 */

export const LIKE_LABEL = 'スキ';
export const LIKE_SAVE_FAILED = 'スキを保存できませんでした。もう一度お試しください。';
export const LIKED_TITLE = 'スキした番組';
export const LIKED_EMPTY_TEXT = '番組の「スキ」を選択すると、ここに表示されます。';
/**
 * 「スキした番組」の画面の見出しの下の一文。
 *
 * @param n 表示する本数の上限
 * @returns 一文
 */
export const likedAllLead = (n: number): string =>
  `スキした番組を、新しくスキした順に${n}本まで表示します。`;
