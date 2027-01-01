/**
 * 再生画面に出す音声の文字起こし。副作用なし。クライアントでも使う。
 *
 * 行は始まりの時刻のみを持つ（caption_linesに終わりがない）ので、出している長さは次の行までとし、文の長さで上限を決める。
 *
 * @see docs/design/playback.md §11.8
 * @module
 */

/** 文字起こしの1行 */
export interface TranscriptLine {
  /** 行の始まりの位置（動画の先頭からの秒） */
  t: number;
  text: string;
}

/** 1文字あたりの見込みの秒と、出す長さの下限・上限（秒）。話す速さは1秒に5〜8文字ほど */
const SEC_PER_CHAR = 0.25;
const MIN_SHOW_SEC = 2;
const MAX_SHOW_SEC = 10;

/**
 * その行を出す長さを求める。次の行の始まりまでで、文の長さから見込んだ長さを超えない
 *
 * @param line 対象の行
 * @param next 次の行。なければ`undefined`
 * @returns 出す長さ（秒）
 */
function showSec(line: TranscriptLine, next: TranscriptLine | undefined): number {
  const byLength = Math.min(
    MAX_SHOW_SEC,
    Math.max(MIN_SHOW_SEC, 1 + line.text.length * SEC_PER_CHAR),
  );
  return next === undefined ? byLength : Math.min(byLength, next.t - line.t);
}

/**
 * 指定の位置に出す行の文を返す
 *
 * @param lines 文字起こしの行（`t`の昇順）
 * @param sec 動画の先頭からの秒
 * @returns 出す文。出す行がなければ`null`
 */
export function transcriptTextAt(lines: readonly TranscriptLine[], sec: number): string | null {
  // tがsec以下の最後の行を二分探索で探す
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((lines[mid]?.t ?? Infinity) <= sec) lo = mid + 1;
    else hi = mid;
  }
  const line = lines[lo - 1];
  if (line === undefined) return null;
  return sec < line.t + showSec(line, lines[lo]) ? line.text : null;
}
