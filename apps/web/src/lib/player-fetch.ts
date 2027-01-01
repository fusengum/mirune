/**
 * 字幕・データ放送のファイルを、映像の読み込みと取り合わないように少しずつ読み足すための部品（副作用なし）。
 * 録画サーバーまでの回線が5〜6Mbpsのとき、開始直後に数MBを一気に取ると映像の断片が待たされ、再生が止まる。
 *  - 一度に読む量を抑える（CHUNK_BYTES）
 *  - 映像の先読みが十分あるときのみ次を読む（bufferedAheadSec）
 *
 * @see docs/design/playback.md §11.5
 * @module
 */

/** 一度に読む上限。5Mbpsで約0.4秒 */
export const CHUNK_BYTES = 256 * 1024;
/** 映像の先読みがこの秒数以上あるときだけ、字幕・データ放送を読み足す */
export const MIN_BUFFER_AHEAD_SEC = 6;
/**
 * 先読みが足りなくても、前の読み足しからこの時間が過ぎたら1回は読む（回線が映像にぎりぎりのときも、
 * 字幕・データ放送が少しずつは届くように。256KBを2秒ごとなら約1Mbps）
 */
export const MAX_WAIT_MS = 2_000;

/**
 * いま読み足してよいか。映像の先読みが十分か、前回から十分に時間が過ぎたとき
 *
 * @param aheadSec 映像の先読み（秒）
 * @param msSinceLastFetch 前回の読み足しからの時間（ミリ秒）
 * @returns 読み足してよいときはtrue
 */
export function shouldFetchNow(aheadSec: number, msSinceLastFetch: number): boolean {
  return aheadSec >= MIN_BUFFER_AHEAD_SEC || msSinceLastFetch >= MAX_WAIT_MS;
}

/**
 * いまの位置から、途切れずに再生できる先読みの秒数。止まっているときは十分あるとみなす
 *
 * @param video 映像の再生位置と読み込み済みの範囲
 * @returns 先読みの秒数
 */
export function bufferedAheadSec(video: {
  currentTime: number;
  paused: boolean;
  ended: boolean;
  buffered: { length: number; start: (i: number) => number; end: (i: number) => number };
}): number {
  if (video.paused || video.ended) return Number.POSITIVE_INFINITY;
  const t = video.currentTime;
  for (let i = 0; i < video.buffered.length; i += 1) {
    if (video.buffered.start(i) - 0.5 <= t && t <= video.buffered.end(i)) {
      return video.buffered.end(i) - t;
    }
  }
  return 0;
}

/**
 * Rangeの要求の範囲。読み終えた1バイト手前から（伸びていないときに416を返させない）
 *
 * @param offset 読み終えた位置（バイト）
 * @param chunk 一度に読む量（バイト）
 * @returns Rangeヘッダーの値
 */
export function rangeHeader(offset: number, chunk = CHUNK_BYTES): string {
  const from = Math.max(0, offset - 1);
  return `bytes=${from}-${from + chunk - 1}`;
}

/**
 * 206のContent-Range（`bytes 0-999/5000`）から全体の大きさ。分からなければnull
 *
 * @param contentRange Content-Rangeヘッダーの値
 * @returns 全体の大きさ（バイト）
 */
export function totalSizeOf(contentRange: string | null): number | null {
  const match = /\/(\d+)$/.exec(contentRange ?? '');
  return match === null ? null : Number(match[1]);
}

/** 応答を1歩ぶん解釈した結果 */
export interface FetchStep {
  /** 新しく読めたバイト列（重なりの1バイトは除く） */
  bytes: Uint8Array;
  /** 読み終えた位置 */
  offset: number;
  /** この先まだ残っているか（分かるとき） */
  more: boolean;
}

/**
 * 応答を1歩ぶん解釈する。200（Rangeを無視して全体）なら頭から、206なら重なりの1バイトを除く。
 * 416・404など、ほかは何も読めなかったとしてnull
 *
 * @param status 応答のステータス
 * @param body 応答の本文
 * @param contentRange Content-Rangeヘッダーの値
 * @param offset 読み終えた位置（バイト）
 * @returns 解釈した結果。何も読めなかったときはnull
 */
export function interpretStep(
  status: number,
  body: Uint8Array,
  contentRange: string | null,
  offset: number,
): FetchStep | null {
  if (status === 200) {
    return { bytes: body, offset: body.length, more: false };
  }
  if (status !== 206) return null;
  const bytes = offset > 0 ? body.subarray(1) : body;
  const next = offset + bytes.length;
  const total = totalSizeOf(contentRange);
  return { bytes, offset: next, more: total !== null && next < total };
}
