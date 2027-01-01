/**
 * ストーリーボード（シークバーに重ねたときに出すサムネイル）の決まり。
 *
 * 実体（変換済み／コピーしたDR）の隣に、数十枚ずつ1枚にまとめた画像（スプライト）と、その索引のJSONを置く。
 * workerが作り、webが配る。時刻の対応とまとめ方の決まりは、両方が同じ値で話すためここに置く。副作用はない。
 *
 * @see docs/design/storyboard.md
 * @module
 */
import { z } from 'zod';

/** 1枚のサムネイルの幅（高さは映像の表示の比率から決める） */
export const STORYBOARD_TILE_WIDTH = 160;
/** 1枚の画像に並べるサムネイルの列の数 */
export const STORYBOARD_COLS = 10;
/** 1枚の画像に並べるサムネイルの行の数 */
export const STORYBOARD_ROWS = 10;
/** サムネイルの間隔の下限（秒） */
export const STORYBOARD_MIN_INTERVAL_SEC = 10;
/** 1番組のサムネイルの数の上限。長い番組は間隔を広げてこの数に収める（2時間の番組が10秒おきで720枚） */
export const STORYBOARD_MAX_TILES = 720;
/** 索引のバージョン。形を変えたら上げる（古い索引は読めず、サムネイルなしとして扱う） */
export const STORYBOARD_VERSION = 1;

/** 索引（`.sb.json`）の形式のスキーマ */
export const storyboardMetaSchema = z.object({
  version: z.literal(STORYBOARD_VERSION),
  /** サムネイルの間隔（秒）。i番目のサムネイルは、ファイルの時刻でi×間隔のサムネイル */
  intervalSec: z.number().int().positive(),
  tileWidth: z.number().int().positive(),
  tileHeight: z.number().int().positive(),
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
  /** サムネイルの数 */
  count: z.number().int().positive(),
  /** 画像の数 */
  sheets: z.number().int().positive(),
  /**
   * 再生の秒 + この値 = ファイルの時刻（秒）。DRは、再生の0秒（最初の映像）が流れの頭（音声が先に始まる）より
   * 遅いぶん。変換済みは0
   */
  shiftSec: z.number().min(-10).max(10),
});
/** 索引の内容 */
export type StoryboardMeta = z.infer<typeof storyboardMetaSchema>;

/**
 * サムネイルの間隔。10秒おきで、上限の枚数を超える長さの番組は、5秒の単位で広げる。
 *
 * @param durationSec 番組の長さ（秒）
 * @returns サムネイルの間隔（秒）
 */
export function storyboardInterval(durationSec: number): number {
  const needed = Math.ceil(durationSec / STORYBOARD_MAX_TILES);
  return Math.max(STORYBOARD_MIN_INTERVAL_SEC, Math.ceil(needed / 5) * 5);
}

/**
 * 長さ（秒）からサムネイルの数と画像の数を決める。サムネイルの数は切り捨て（最後のサムネイルの時刻が長さの手前に収まる。キーフレームだけを
 * 読むので、終わり近くの時刻のサムネイルは取れないことがある）。長さが読めないか0以下ならサムネイルなし（null）
 *
 * @param durationSec 映像の長さ（秒）
 * @param intervalSec サムネイルの間隔（秒）
 * @returns サムネイルの数と画像の数。サムネイルなしならnull
 */
export function storyboardCounts(
  durationSec: number,
  intervalSec: number,
): { count: number; sheets: number } | null {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
  const count = Math.max(1, Math.floor(durationSec / intervalSec));
  return { count, sheets: Math.ceil(count / (STORYBOARD_COLS * STORYBOARD_ROWS)) };
}

/** 1枚のサムネイルの、画像の中の位置 */
export interface StoryboardTile {
  /** 画像の番号（0から） */
  sheet: number;
  /** 列（0から） */
  col: number;
  /** 行（0から） */
  row: number;
}

/**
 * 再生の秒に当たるサムネイル。一番近いサムネイルを返し、範囲の外は両端のサムネイル。
 *
 * @param meta 索引の内容
 * @param playSec 再生の秒
 * @returns サムネイルの位置
 */
export function storyboardTileAt(meta: StoryboardMeta, playSec: number): StoryboardTile {
  const index = Math.min(
    meta.count - 1,
    Math.max(0, Math.round((playSec + meta.shiftSec) / meta.intervalSec)),
  );
  const perSheet = meta.cols * meta.rows;
  const within = index % perSheet;
  return {
    sheet: Math.floor(index / perSheet),
    col: within % meta.cols,
    row: Math.floor(within / meta.cols),
  };
}

/**
 * 実体のファイルの拡張子を除いた名前。隣に置く索引・画像の名前の元。
 *
 * @param mediaPath 実体のファイルのパス
 * @returns 拡張子を除いたパス
 */
const stemOf = (mediaPath: string): string => mediaPath.replace(/\.[^./]+$/, '');
/**
 * 索引のパス。
 *
 * @param mediaPath 実体のファイルのパス
 * @returns 索引のパス（`<実体>.sb.json`）
 */
export const storyboardMetaPath = (mediaPath: string): string => `${stemOf(mediaPath)}.sb.json`;
/**
 * 画像のパス。
 *
 * @param mediaPath 実体のファイルのパス
 * @param sheet 画像の番号（0から）
 * @returns 画像のパス（`<実体>.sb-<番号>.jpg`）
 */
export const storyboardSheetPath = (mediaPath: string, sheet: number): string =>
  `${stemOf(mediaPath)}.sb-${String(sheet)}.jpg`;

/**
 * ディレクトリの中のファイル名が、この実体のストーリーボード（索引・画像）か。実体と一緒に消すために使う。
 *
 * @param mediaPath 実体のファイルのパス
 * @param fileName 調べるファイル名
 * @returns ストーリーボードのファイル（区間の一覧を含む）ならtrue
 */
export function isStoryboardFileName(mediaPath: string, fileName: string): boolean {
  const base = stemOf(mediaPath).slice(stemOf(mediaPath).lastIndexOf('/') + 1);
  if (!fileName.startsWith(`${base}.s`)) return false;
  const rest = fileName.slice(base.length);
  // 区間の一覧（sections.ts）も、実体の隣のファイルとして一緒に消す
  return rest === '.sb.json' || rest === '.sections.json' || /^\.sb-\d+\.jpg$/.test(rest);
}
