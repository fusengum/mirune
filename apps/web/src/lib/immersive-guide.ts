/**
 * イマーシブの番組表の判定と文言。副作用なし。
 *
 * 金の枠と下のバーはDOMを直接書き換える（セルごとに状態を持たない）ので、決まりはここに集める。
 *
 * @see docs/design/immersive-mode.md §3.5
 * @module
 */

/** 下のバーの案内（ポインターのある端末） */
export const IMMERSIVE_GUIDE_HINT_POINTER =
  '番組にポインターを重ねると枠が移動し、選択すると詳細を表示します';
/** 下のバーの案内（タッチの端末。1回目で枠が移動し、2回目で詳細を開く） */
export const IMMERSIVE_GUIDE_HINT_TOUCH =
  '番組を選択すると枠が移動し、もう一度選択すると詳細を表示します';
/** 下のバーの名前（読み上げ） */
export const IMMERSIVE_GUIDE_BAND_LABEL = '選択している番組';
/** 「現在の時刻へ移動」ボタンの文言 */
export const IMMERSIVE_GUIDE_NOW_BUTTON = '現在の時刻へ移動';

/**
 * 下のバーの2行目を作る。局・時刻・ジャンルを全角の空白で区切る（ジャンルのない番組は省く）
 *
 * @param parts 局名、時刻の範囲、ジャンル（ない番組はnull）
 * @returns 2行目の文
 */
export function guideBandMeta(parts: {
  channel: string;
  timeRange: string;
  genre: string | null;
}): string {
  return [parts.channel, parts.timeRange, parts.genre]
    .filter((p): p is string => p !== null && p !== '')
    .join('　');
}

/**
 * タッチの端末で、セルを押したときの動きを決める。枠が別のセル（または未選択）にあれば枠を移動し、
 * 枠のあるセルをもう一度押したら詳細を開く
 *
 * @param focusedId 枠のあるセルの番号。未選択ならnull
 * @param tappedId 押したセルの番号
 * @returns 枠を移動する（`focus`）か、詳細を開く（`open`）か
 */
export function tapAction(focusedId: string | null, tappedId: string): 'focus' | 'open' {
  return focusedId === tappedId ? 'open' : 'focus';
}
