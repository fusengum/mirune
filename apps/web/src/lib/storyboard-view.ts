/**
 * シークバーのストーリーボードを、バーの位置（タイムラインの秒）から引く。副作用はない。
 *
 * サムネイルは実体（いま再生している録画の、変換済みかDR）のものなので、タイムラインの秒をその録画の秒にしてから引く
 * （録画の秒 = タイムラインの秒 − `shiftSec`。`lib/player-line.ts`）。ほかの録画の範囲（録画が分かれた番組）は、サムネイルがない。
 *
 * @see docs/design/storyboard.md §7
 * @module
 */
import {
  type StoryboardMeta,
  type StoryboardTile,
  storyboardTileAt,
} from '@mirune/shared/playback';

/** いまの録画が、シークバーのタイムライン上で占める位置 */
export interface StoryboardSpan {
  /** タイムラインの秒 − この値 = 録画の秒（いまの録画の頭がタイムラインのどこか） */
  shiftSec: number;
  /** いまの録画がタイムライン上で占める範囲の始まり（秒） */
  fromSec: number;
  /** 範囲の終わり（秒） */
  toSec: number;
}

/**
 * タイムラインの秒に当たるサムネイルを引く
 *
 * @param meta ストーリーボードの索引
 * @param span いまの録画の位置
 * @param lineSec タイムライン上の秒
 * @returns サムネイル。いまの録画の範囲の外はnull
 */
export function storyboardTileForLine(
  meta: StoryboardMeta,
  span: StoryboardSpan,
  lineSec: number,
): StoryboardTile | null {
  if (lineSec < span.fromSec || lineSec > span.toSec) return null;
  return storyboardTileAt(meta, lineSec - span.shiftSec);
}

/**
 * 画像1枚の取得先（webのAPI）のURL
 *
 * @param mediaId 実体のid
 * @param sheet 画像の番号
 * @returns URL
 */
export const storyboardSheetUrl = (mediaId: number, sheet: number): string =>
  `/api/storyboards/${String(mediaId)}/${String(sheet)}`;

/**
 * 1つのサムネイルを、画像（スプライト）の一部として表示するCSSを作る。画像の幅・高さを、表示のサイズの列数・行数倍にして位置を合わせる
 *
 * @param meta ストーリーボードの索引
 * @param tile 表示するサムネイル
 * @returns `background-size`と`background-position`の値
 */
export function storyboardTileStyle(
  meta: StoryboardMeta,
  tile: StoryboardTile,
): { backgroundSize: string; backgroundPosition: string } {
  const percent = (index: number, count: number): string =>
    `${count > 1 ? ((index / (count - 1)) * 100).toFixed(4) : '0'}%`;
  return {
    backgroundSize: `${String(meta.cols * 100)}% ${String(meta.rows * 100)}%`,
    backgroundPosition: `${percent(tile.col, meta.cols)} ${percent(tile.row, meta.rows)}`,
  };
}
