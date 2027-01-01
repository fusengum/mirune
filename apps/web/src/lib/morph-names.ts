/**
 * つながる遷移（`components/Glide.tsx`の`Morph`）の名前。遷移元と遷移先で同じ名前を作るため、ここだけで決める。
 * 名前は画面に同時に1つ（重なるとブラウザが遷移を取り消す）。
 *
 * @module
 */

/**
 * ユーザーの選択の丸から上のメニューの丸へつなぐ遷移の名前を作る。
 *
 * @param viewerId ユーザーのID
 * @returns 遷移の名前（ユーザーごと）
 */
export const viewerMorphName = (viewerId: number): string => `viewer-${viewerId}`;
