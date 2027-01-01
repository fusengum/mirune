/**
 * 全録のリング（mirakcのタイムシフトのts-file）を直接読む。
 *
 * mirakcのファイルの形は次のとおり。
 *
 * - data-fileの`records["<id>"].start.pos`が、その記録の先頭のts-file上のバイト位置
 * - 記録の頭からNバイト目は、ts-fileの`(start.pos + N) % ts-file の大きさ`（終端で0に戻る）
 * - ts-fileの大きさ = chunk_size × num_chunks（予備のチャンクを含む）。data-fileのmax_chunksは予備を除くので使わない
 * - リングには前の周回のデータが残っている。「ゼロなら未書き込み」とは言えないので、書き込みの境はTOTの時刻で判定する
 *
 * 外部のコマンドは呼び出さない（fsだけ）。呼び出し側はMIRUNE_RING_ROOTの下であることを先に確かめる。
 *
 * @see docs/design/playback.md §9.4
 * @module
 */
import { type FileHandle, open, readFile, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { TS_PACKET, findTots } from './ts-time';

/** mirakcのdata-fileのうち、記録の先頭の位置を読むのに使う部分 */
const dataFileSchema = z.object({
  records: z.record(
    z.string(),
    z.object({
      start: z.object({ pos: z.number().int().nonnegative() }),
    }),
  ),
});

/**
 * data-fileの中身から、記録の先頭の位置を取る
 *
 * @param text data-fileの中身（JSON）
 * @param recordId mirakcの記録のID
 * @returns ts-file上のバイト位置。記録がなければnull
 * @throws JSONでない、または形が違うとき（Zodの例外）
 */
export function parseRecordStart(text: string, recordId: number): number | null {
  const parsed = dataFileSchema.parse(JSON.parse(text));
  return parsed.records[String(recordId)]?.start.pos ?? null;
}

/**
 * 記録の頭からrelバイト目の、ts-file上の位置を求める
 *
 * @param startPos 記録の先頭のts-file上の位置
 * @param rel 記録の頭からのバイト位置
 * @param fileSize ts-fileの大きさ（バイト）
 * @returns ts-file上のバイト位置（終端で0に戻る）
 */
export const ringPosition = (startPos: number, rel: number, fileSize: number): number =>
  (startPos + rel) % fileSize;

/** 全録のリング上の、1つの記録の場所 */
export interface RingLocation {
  /** ts-fileのパス */
  tsFile: string;
  /** 記録の先頭のts-file上の位置 */
  startPos: number;
  /** ts-fileの大きさ。折り返しの法 */
  fileSize: number;
}

/**
 * data-fileとts-fileを見て、記録の場所を決める
 *
 * @param input ts-fileとdata-fileのパス、mirakcの記録のID
 * @returns 記録の場所。記録がdata-fileにない・形が違う・読めなければnull
 */
export async function locateRecord(input: {
  tsFile: string;
  dataFile: string;
  recordId: number;
}): Promise<RingLocation | null> {
  try {
    const startPos = parseRecordStart(await readFile(input.dataFile, 'utf8'), input.recordId);
    if (startPos === null) return null;
    const { size, isFile } = await stat(input.tsFile).then((s) => ({
      size: s.size,
      isFile: s.isFile(),
    }));
    if (!isFile || size <= 0 || startPos >= size) return null;
    return { tsFile: input.tsFile, startPos, fileSize: size };
  } catch {
    return null;
  }
}

/**
 * 範囲 [rel, rel+length) を、折り返しをまたいでも1本の読み取りの列にする（ファイルの位置の組）
 *
 * @param startPos 記録の先頭のts-file上の位置
 * @param rel 記録の頭からの、読み始めるバイト位置
 * @param length 読むバイト数
 * @param fileSize ts-fileの大きさ（バイト）
 * @returns ファイル上の位置と長さの組。折り返しをまたぐときは2つ以上
 */
export function ringSpans(
  startPos: number,
  rel: number,
  length: number,
  fileSize: number,
): { pos: number; length: number }[] {
  const spans: { pos: number; length: number }[] = [];
  let pos = ringPosition(startPos, rel, fileSize);
  let rest = length;
  while (rest > 0) {
    const take = Math.min(rest, fileSize - pos);
    spans.push({ pos, length: take });
    rest -= take;
    pos = 0;
  }
  return spans;
}

/** 1回に読むバイト数（1MiB） */
const READ_CHUNK = 1024 * 1024;

/**
 * 指定の長さが埋まるか、ファイルの終わりに着くまで読む
 *
 * @param handle 読み出し元のファイル
 * @param pos ファイル上の読み始めの位置
 * @param length 読むバイト数
 * @param into 書き込み先のバッファ
 * @param at 書き込み先の書き始めの位置
 * @returns 実際に読めたバイト数
 */
async function readFully(
  handle: FileHandle,
  pos: number,
  length: number,
  into: Buffer,
  at: number,
): Promise<number> {
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(into, at + done, length - done, pos + done);
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return done;
}

/**
 * 記録の頭からrelの位置からlengthバイトを読む
 *
 * @param location 記録の場所
 * @param rel 記録の頭からの、読み始めるバイト位置
 * @param length 読むバイト数
 * @returns 読めたバイト列（ファイルの終わりを超えた分は短くなる）
 */
export async function readRing(
  location: RingLocation,
  rel: number,
  length: number,
): Promise<Buffer> {
  const handle = await open(location.tsFile, 'r');
  try {
    const out = Buffer.allocUnsafe(length);
    let filled = 0;
    for (const span of ringSpans(location.startPos, rel, length, location.fileSize)) {
      const got = await readFully(handle, span.pos, span.length, out, filled);
      filled += got;
      if (got < span.length) break;
    }
    return out.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

/**
 * 記録の [startRel, endRel) を流すReadableを作る。読み手が止めたらファイルを閉じる
 *
 * @param location 記録の場所
 * @param startRel 記録の頭からの、読み始めるバイト位置
 * @param endRel 記録の頭からの、読み終わるバイト位置（含まない）
 * @returns バイト列のReadable
 */
export function streamRing(location: RingLocation, startRel: number, endRel: number): Readable {
  async function* chunks(): AsyncGenerator<Buffer> {
    const handle = await open(location.tsFile, 'r');
    try {
      for (const span of ringSpans(
        location.startPos,
        startRel,
        endRel - startRel,
        location.fileSize,
      )) {
        let pos = span.pos;
        let rest = span.length;
        while (rest > 0) {
          const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK, rest));
          const got = await readFully(handle, pos, buffer.length, buffer, 0);
          if (got === 0) return;
          yield buffer.subarray(0, got);
          pos += got;
          rest -= got;
        }
      }
    } finally {
      await handle.close();
    }
  }
  return Readable.from(chunks(), { objectMode: false });
}

/** 時刻が前のTOTより戻る（古い周回のデータに入った）とみなす幅 */
const TOT_BACKWARD_TOLERANCE_MS = 2000;
/** 時刻が前のTOTよりこれ以上進んだら、同じ連続したデータではないとみなす */
const TOT_FORWARD_LIMIT_MS = 60_000;
/** 記録の開始時刻より少し前でも、新しいデータとみなす幅（放送の時計とmirakcの時計のずれ） */
const TOT_START_TOLERANCE_MS = 60_000;
/** TOTがこの長さ見つからなければ、書き込みの先に出たとみなす（TOTは5秒ごと。13Mbpsで約8MB） */
const NO_TOT_LIMIT_BYTES = 24 * 1024 * 1024;
/** TOTを探すときに、1回に読む大きさ（バイト） */
const SCAN_BLOCK = TS_PACKET * 5000;

/** {@link scanFreshEnd}の結果 */
export interface FreshScan {
  /** 新しいデータが続く、最後のTOTの位置（記録の頭からのバイト数）。ここまでは読める */
  endRel: number;
  /** そのTOTの時刻（UNIXミリ秒）。1つも見つからなければ引き継いだ値のまま */
  lastTotMs: number | null;
}

/**
 * 記録の頭からfromRel（188の倍数）より先で、いま書かれたデータがどこまで続くかをTOTの時刻で調べる。
 * 書き込みは先頭から順に進むので、新しいデータは連続した前半で、その先には古い周回のデータ（時刻が古い）か
 * 何もない領域が続く。最後の「新しい」TOTの位置までを返す（それより先の端数は、次のTOTが届くまで読まない）。
 * 時刻は、記録の開始時刻（notBeforeMs）より古い、前のTOTより戻る、前のTOTより1分以上先、のどれかで「古い」とする。
 *
 * @param read 記録の頭からの位置と長さでバイト列を読む関数
 * @param input 調べ始める位置（fromRel）、記録の開始時刻（notBeforeMs。UNIXミリ秒）、前回までの最後のTOTの時刻、調べる先の上限（maxAheadBytes）
 * @returns 新しいデータが続く位置と、最後のTOTの時刻
 */
export async function scanFreshEnd(
  read: (rel: number, length: number) => Promise<Buffer>,
  input: {
    fromRel: number;
    notBeforeMs: number;
    lastTotMs: number | null;
    maxAheadBytes: number;
  },
): Promise<FreshScan> {
  let rel = input.fromRel;
  let endRel = input.fromRel;
  let last = input.lastTotMs;
  const floor = input.notBeforeMs - TOT_START_TOLERANCE_MS;
  while (rel - input.fromRel < input.maxAheadBytes) {
    const block = await read(rel, SCAN_BLOCK);
    const whole = block.length - (block.length % TS_PACKET);
    if (whole === 0) break;
    for (const tot of findTots(block.subarray(0, whole))) {
      const fresh =
        tot.epochMs >= floor &&
        (last === null ||
          (tot.epochMs >= last - TOT_BACKWARD_TOLERANCE_MS &&
            tot.epochMs <= last + TOT_FORWARD_LIMIT_MS));
      if (!fresh) return { endRel, lastTotMs: last };
      endRel = rel + tot.offset;
      last = tot.epochMs;
    }
    rel += whole;
    if (block.length < SCAN_BLOCK) break;
    if (rel - endRel > NO_TOT_LIMIT_BYTES) break;
  }
  return { endRel, lastTotMs: last };
}
