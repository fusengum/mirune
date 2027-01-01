/**
 * サムネイルを取る位置。副作用なし。
 *
 * 録画の頭は大体CMが終わる直前なので、時間を置いた位置から取る。
 * ffmpegは、この位置から続くキーフレーム30枚（約45秒）の中から代表の1枚を選ぶ（thumbnail=30）。
 *
 * @see docs/design/thumbnails.md §2
 * @module
 */
import { type MsRange, toMediaSegments } from './cm-segments';

/** CMの解析がないときの位置：番組の長さのこの割合と、{@link THUMBNAIL_MIN_SEC}の遅いほう */
export const THUMBNAIL_FRACTION = 0.1;
/** CMの解析がないときの位置の下限（秒） */
export const THUMBNAIL_MIN_SEC = 60;
/** 位置から続けて読む長さ（秒。キーフレーム30枚の目安）。本編の区間をはみ出さないよう、位置の選び方に使う */
export const THUMBNAIL_WINDOW_SEC = 45;
/** CMの解析があるとき、本編の区間の頭から入る秒数 */
export const THUMBNAIL_MAIN_OFFSET_SEC = 30;
/** 「最初の本編の区間」とみなす長さ（秒。頭から入る秒数＋読む長さ＋余裕）。これより短い区間（冒頭の短い場面など）は飛ばす */
export const THUMBNAIL_MAIN_MIN_SEC = THUMBNAIL_MAIN_OFFSET_SEC + THUMBNAIL_WINDOW_SEC + 15;

/** CMの解析の結果（cm_analysesの1行）と、取るファイルの時刻の原点 */
export interface ThumbnailCm {
  /** 原点（originPts）からのミリ秒のCMの区間 */
  segments: readonly MsRange[];
  /** 区間の時刻の原点のPTS */
  originPts: number;
  /**
   * 取るファイルのffmpegの0秒に当たるPTS（`-ss`の基準。format.start_timeをPTSにした値）。変換済みでは
   * program_media.play_origin_ptsと同じ。DRのファイルでは、再生の原点（最初の映像のPTS）より音声の先行分
   * （0.3〜0.4秒）早いので、再生の原点を渡さない。分からなければnull（差を0とする。ずれは最大0.6秒程度）
   */
  fileOriginPts: number | null;
}

/**
 * ファイルの頭からの秒で、サムネイルを取る位置を返す（`-ss`に渡す値）。
 * - CMの解析がある：CMを除いた本編の区間のうち、最初の十分な長さ（THUMBNAIL_MAIN_MIN_SEC以上）の区間の頭＋30秒。
 *   十分な長さの区間がなければ、いちばん長い本編の区間の真ん中（読む45秒が収まる位置）。本編の区間がなければ、解析がないときと同じ
 * - CMの解析がない：番組の長さの10 %と60秒の遅いほう。ただし長さの半分までに収める（120秒より短い番組）
 * - 長さが分からない：1秒
 * - leadSec：ファイルの頭にある、番組の始まりより前の長さ（休止明けの番組の頭の休止中の画）。番組の始まりを
 *   ファイルの0秒とみなして位置を決め、その分あとにずらす（頭の分はCMと同じに飛ばす）
 *
 * @param durationSec ファイルの長さ（秒）。分からなければnull
 * @param cm CMの解析の結果。解析がなければnull
 * @param leadSec ファイルの頭にある、番組の始まりより前の長さ（秒）
 * @returns サムネイルを取る位置（ファイルの頭からの秒）
 */
export function thumbnailSeekSec(
  durationSec: number | null,
  cm: ThumbnailCm | null = null,
  leadSec = 0,
): number {
  if (durationSec === null || durationSec <= 0) return 1;
  const lead = leadSec > 0 && leadSec < durationSec ? leadSec : 0;
  const body = durationSec - lead;
  const fallback =
    lead + Math.min(Math.max(body * THUMBNAIL_FRACTION, THUMBNAIL_MIN_SEC), body / 2);
  if (cm === null) return fallback;

  const cmRanges = toMediaSegments(cm.segments, cm.originPts, cm.fileOriginPts, durationSec).sort(
    (a, b) => a.startSec - b.startSec,
  );
  if (lead > 0) cmRanges.unshift({ startSec: 0, endSec: lead });
  const main: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const range of cmRanges) {
    if (range.startSec > cursor) main.push({ start: cursor, end: range.startSec });
    cursor = Math.max(cursor, range.endSec);
  }
  if (cursor < durationSec) main.push({ start: cursor, end: durationSec });

  const first = main.find((range) => range.end - range.start >= THUMBNAIL_MAIN_MIN_SEC);
  if (first !== undefined) return first.start + THUMBNAIL_MAIN_OFFSET_SEC;
  const longest = main.reduce<{ start: number; end: number } | null>(
    (best, range) =>
      best === null || range.end - range.start > best.end - best.start ? range : best,
    null,
  );
  if (longest === null) return fallback;
  return longest.start + Math.max(0, (longest.end - longest.start - THUMBNAIL_WINDOW_SEC) / 2);
}
