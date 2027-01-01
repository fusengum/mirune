/**
 * プレーヤーの「タイムラインの秒」と「録画の秒」の行き来。副作用なし。
 *
 * - タイムラインの秒：シークバー、位置の表示、CMの区間、チャプター、続きの位置の受け渡し
 * - 録画の秒：streamerのセッション、見られる範囲の判定、続きの位置の保存（いま再生している録画の頭から）
 *   録画の秒 = タイムラインの秒 − part.startSec + part.trimHeadSec
 *
 * 録画が1つの線（startSec・trimHeadSecとも0）では、2つの秒は同じ値になり、変換は何も変えない。
 *
 * @see docs/design/split-recordings.md §5.1
 * @module
 */
import type { TimeRange } from './player-seek';
import { type StoredWatch, resumeSecOf } from './watch-resume';
import { type TimelinePart, type WatchTimeline, locate, toLineSec } from './watch-timeline';

/**
 * タイムラインの何番目かの録画。番号が範囲の外なら最初の録画（線には1つ以上の録画がある）
 *
 * @param timeline 線
 * @param index 録画の番号
 * @returns 録画
 * @throws 線に録画がないとき
 */
export function partOf(timeline: WatchTimeline, index: number): TimelinePart {
  const part = timeline.parts[index] ?? timeline.parts[0];
  if (part === undefined) throw new Error('線に録画がありません');
  return part;
}

/**
 * タイムラインの秒 = 録画の秒 + この差
 *
 * @param part 録画
 * @returns タイムラインの秒と録画の秒の差（秒）
 */
export function partShiftSec(part: TimelinePart): number {
  return part.startSec - part.trimHeadSec;
}

/**
 * 録画の終わり（録画の秒）。1秒より短くはしない（バーの全長を0にしない）
 *
 * @param part 録画
 * @returns 録画の終わり（録画の秒）
 */
export function partEndSec(part: TimelinePart): number {
  return Math.max(1, part.durationSec + part.trimHeadSec);
}

/**
 * タイムラインの秒 → 始める録画とその録画の秒。録画がない区間は次の録画の頭
 *
 * @param timeline 線
 * @param lineSec タイムラインの秒
 * @returns 録画の番号と、その録画の秒
 */
export function startPoint(
  timeline: WatchTimeline,
  lineSec: number,
): { partIndex: number; partSec: number } {
  const located = locate(timeline, lineSec);
  const at = located.kind === 'part' ? located : located.next;
  return { partIndex: at.partIndex, partSec: at.partSec };
}

/**
 * 続きから再生する位置（タイムラインの秒）。続きがなければnull。録画がない区間にあるときは次の録画の頭
 *
 * @param timeline 線
 * @param stored 保存した視聴の記録（なければnull）
 * @returns タイムラインの秒。続きがなければnull
 */
export function resumeLineSecOf(
  timeline: WatchTimeline,
  stored: StoredWatch | null,
): number | null {
  const sec = resumeSecOf(stored, {
    offsetMs: timeline.offsetMs,
    totalSec: timeline.totalSec,
    recording: timeline.recording,
  });
  if (sec === null) return null;
  const at = startPoint(timeline, sec);
  return toLineSec(timeline, at.partIndex, at.partSec);
}

/**
 * セッションを始める位置（録画の秒）。前の録画と重なって切った頭（trimHeadSec）より手前と、
 * 終わりの1秒より先からは始めない
 *
 * @param part 録画
 * @param partSec 始めたい位置（録画の秒）
 * @returns 始める位置（録画の秒）
 */
export function clampPartStart(part: TimelinePart, partSec: number): number {
  const end = partEndSec(part);
  return Math.min(Math.max(part.trimHeadSec, partSec), Math.max(part.trimHeadSec, end - 1));
}

/**
 * 録画の秒の範囲をタイムラインの秒の範囲にする（バーの「見られる範囲」「読み込み済み」の描画用）
 *
 * @param part 録画
 * @param ranges 録画の秒の範囲
 * @returns タイムラインの秒の範囲
 */
export function rangesToLine(part: TimelinePart, ranges: readonly TimeRange[]): TimeRange[] {
  const shift = partShiftSec(part);
  return ranges.map((range) => ({ start: range.start + shift, end: range.end + shift }));
}

/**
 * バーで「見られる範囲」を塗り始める位置（タイムラインの秒）。セッションの映像の0秒（録画の秒）を線にした位置で、
 * 録画の頭より手前（前の録画の範囲）には塗らない
 *
 * @param part 録画
 * @param originSec セッションの映像の0秒（録画の秒）
 * @returns 塗り始める位置（タイムラインの秒）
 */
export function barOriginSec(part: TimelinePart, originSec: number): number {
  return Math.max(part.startSec, originSec + partShiftSec(part));
}
