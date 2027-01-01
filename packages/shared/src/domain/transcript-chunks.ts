/**
 * 文字起こしの区切り。音声のPCMを300秒ずつ、5秒重ねて切り、
 * 区切りの境目で語が切れて失われないよう、重ねた部分は真ん中で受け持ちを分ける。副作用なし。
 *
 * @see docs/design/transcript-search.md §7.3
 * @module
 */

/** 1つの区切りの長さ（ミリ秒） */
export const TRANSCRIPT_CHUNK_MS = 300_000;
/** 隣の区切りと重ねる長さ（ミリ秒） */
export const TRANSCRIPT_CHUNK_OVERLAP_MS = 5_000;

/** 文字起こしの区切り1つ */
export interface TranscriptChunk {
  /** 区切りの番号（0から） */
  index: number;
  /** 区切りの頭。PCMの頭からのミリ秒 */
  startMs: number;
  /** 区切りの終わり。PCMの頭からのミリ秒 */
  endMs: number;
}

/**
 * 全体の長さから区切りを決める。
 *
 * @param totalMs PCM全体の長さ（ミリ秒）
 * @returns 区切りの一覧。0以下の長さは区切りなし
 */
export function planTranscriptChunks(totalMs: number): TranscriptChunk[] {
  if (totalMs <= 0) return [];
  const stride = TRANSCRIPT_CHUNK_MS - TRANSCRIPT_CHUNK_OVERLAP_MS;
  const chunks: TranscriptChunk[] = [];
  for (let start = 0; ; start += stride) {
    const end = Math.min(start + TRANSCRIPT_CHUNK_MS, totalMs);
    chunks.push({ index: chunks.length, startMs: start, endMs: end });
    if (end >= totalMs) return chunks;
  }
}

/** 起こした区間。startMs・endMsは区切りの頭からのミリ秒 */
export interface ChunkSegment {
  /** 区間の頭（ミリ秒） */
  startMs: number;
  /** 区間の終わり（ミリ秒） */
  endMs: number;
  /** 起こした文字 */
  text: string;
}

/**
 * 区切りの結果から、この区切りが受け持つ区間を採って、PCMの頭からの時刻に直す。
 * 重ねた部分の真ん中を境にして、前の区切りは境より前に始まる区間、後ろの区切りは境以後に始まる区間を採る
 * （境ちょうどに始まる区間が両方から漏れないよう、後ろの側は境以後にする）。
 * 最初の区切りの頭と、最後の区切りの終わりは、境がないので全部採る。
 *
 * @param chunk 区間を採る区切り
 * @param segments この区切りの音声を起こした区間（時刻は区切りの頭から）
 * @param chunkCount 区切りの総数
 * @returns この区切りが受け持つ区間（時刻はPCMの頭から）
 */
export function pickChunkSegments(
  chunk: TranscriptChunk,
  segments: readonly ChunkSegment[],
  chunkCount: number,
): ChunkSegment[] {
  const half = TRANSCRIPT_CHUNK_OVERLAP_MS / 2;
  const from = chunk.index === 0 ? Number.NEGATIVE_INFINITY : chunk.startMs + half;
  const until = chunk.index === chunkCount - 1 ? Number.POSITIVE_INFINITY : chunk.endMs - half;
  return segments
    .map((s) => ({ ...s, startMs: s.startMs + chunk.startMs, endMs: s.endMs + chunk.startMs }))
    .filter((s) => s.startMs >= from && s.startMs < until);
}
