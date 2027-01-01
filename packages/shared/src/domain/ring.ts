/**
 * リングの大きさの換算に関する定数と、リングのファイルの決め方。
 *
 * @see docs/design/skeleton.md §6.2
 * @see docs/design/timeshift-hot-change.md §3.6
 * @module
 */

/** 地デジ1局の放送画質の約7.5GB/時。局ごとの実測（measuredGbPerHour）が出るまでの換算値 */
export const DEFAULT_GB_PER_HOUR = 7.5;

/** 局の実測に使う、録り終えた記録の長さの合計の最低（短いと、番組ごとのビットレートの差で値が揺れる） */
const MEASURE_MIN_MS = 3 * 3_600_000;

/**
 * 全録の記録の大きさと長さから、局の放送画質の1時間あたりの大きさ（GB）を求める。録画中の記録は、大きさと長さの
 * 更新の間隔が違うので使わない。
 *
 * @param records 全録の記録。sizeはバイト、durationはミリ秒、recordingは録画中か
 * @returns 1時間あたりの大きさ（GB）。録り終えた記録の長さの合計が足りなければnull
 */
export function measureGbPerHour(
  records: readonly { size: number; duration: number; recording: boolean }[],
): number | null {
  let bytes = 0;
  let ms = 0;
  for (const record of records) {
    if (record.recording || record.duration <= 0) continue;
    bytes += record.size;
    ms += record.duration;
  }
  if (ms < MEASURE_MIN_MS) return null;
  return Math.round((bytes / 1e9 / (ms / 3_600_000)) * 100) / 100;
}

/**
 * 新しく作るリングのチャンクの大きさ。8192 × 188の倍数（mirakcの既定の154,009,600の4分の1。地デジで約19秒）。
 * チャンクは、mirakcが記録（data-file）を保存し、mirakc-aribがリングをfsyncする単位で、mirakcを起こし直すと
 * 書きかけのチャンクは捨てられる。小さくして、再起動で失う分（最大約80秒 → 約20秒）と、録画中の番組が読めるまでの
 * 遅れを縮める。
 * すでにあるリングは、作ったときの大きさのまま（buildRingPlanのpreviousRings。変えるとdata-fileが作り直しになり、
 * DR（放送画質）の過去分が消えるため）
 */
export const RING_CHUNK_SIZE = 38_502_400;

/**
 * 新しく作るリングの、先頭と末尾の間にあけるチャンクの数。上書きされる直前の一番古い記録を読む間の余裕で、
 * mirakcの既定の大きさ（154,009,600バイト）のチャンク1つ分と同じ余裕を、チャンクの大きさ（既定の4分の1）に合わせて4つにしている
 */
export const RING_NUM_RESERVES = 4;

/** {@link ringChunks}への入力 */
export interface RingChunkInput {
  /** 放送画質を残す日数。正の数 */
  ringDays: number;
  /** 局ごとの実測（GB/時）。未指定かnullならDEFAULT_GB_PER_HOUR */
  gbPerHour?: number | null | undefined;
  /** チャンクの大きさ（バイト）。既定は{@link RING_CHUNK_SIZE} */
  chunkSize?: number;
  /** 先頭と末尾の間にあけるチャンクの数。既定は{@link RING_NUM_RESERVES} */
  numReserves?: number;
}

/**
 * 放送画質を残す日数をリングのnum-chunksに換算する。
 *
 * @param input 換算の入力
 * @returns リングのnum-chunks
 * @throws {RangeError} ringDaysかgbPerHourが正の数でないとき
 */
export function ringChunks({
  ringDays,
  gbPerHour,
  chunkSize = RING_CHUNK_SIZE,
  numReserves = RING_NUM_RESERVES,
}: RingChunkInput): number {
  const rate = gbPerHour ?? DEFAULT_GB_PER_HOUR;
  if (!(ringDays > 0) || !(rate > 0)) {
    throw new RangeError(`ringDaysとgbPerHourは正の数でなければならない: ${ringDays}, ${rate}`);
  }
  return Math.ceil((ringDays * 24 * rate * 1e9) / chunkSize) + numReserves;
}

/**
 * 局のリングのファイル（ts-fileとdata-file）を決める。保存先（ring）のパスとmirakcのサービスIDから決まる。
 *
 * @param storagePath 保存先（ring）のパス
 * @param mirakcServiceId mirakcのサービスID
 * @returns ts-fileとdata-fileのパス
 */
export function ringFilesOf(
  storagePath: string,
  mirakcServiceId: number,
): { tsFile: string; dataFile: string } {
  const base = `${storagePath.replace(/\/+$/, '')}/${mirakcServiceId}`;
  return { tsFile: `${base}.ts`, dataFile: `${base}.json` };
}
