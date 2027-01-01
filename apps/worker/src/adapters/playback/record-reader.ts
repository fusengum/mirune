/**
 * 全録の記録（mirakcのtimeshift record）を読む。放送画質の再生と、録画中の番組の「始めから再生」で使う。
 *
 * - ring：同じマシンにあるリングのファイルを直接読む。録画中でも、書き込みの先頭に5秒ほどの遅れで追いつく（TOTの時刻で判定）
 * - api：mirakcの`/records/{id}/stream`にRangeの開始バイトだけを付けて読む（終端は無視される）。録画中は
 *   records APIのsize（チャンクごとに伸びる。最大約80秒の遅れ）を見て、伸びた分を読み足す
 *
 * どちらも同じ形（{@link RecordReader}）でfeederに渡す。呼び出し側は、読み方を知らなくてよい。
 * 外部のコマンドは呼び出さない（mirakcのAPIとファイルの読み出しのみ）。
 *
 * @see docs/design/playback.md §9.3
 * @module
 */
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { MirakcClient, MirakcTimeshiftRecord } from '@mirune/shared/mirakc';
import type { ReaderKind } from '@mirune/shared/playback';
import { HttpStatusError, openStream } from '../http-download';
import { type RingLocation, readRing, scanFreshEnd, streamRing } from './ring';
import { TS_PACKET, ptsDiffSec, readFirstVideoPts } from './ts-time';

/** 記録の先頭で分かる情報 */
export interface RecordHead {
  /** 記録の大きさ（バイト）。録画中はチャンクが埋まるごとに更新される値 */
  sizeBytes: number;
  /** 記録の長さ（秒）。録画中はチャンクが埋まるごとに更新される値 */
  durationSec: number;
  /** 録画中ならtrue */
  recording: boolean;
  /** 記録の開始（UNIXミリ秒） */
  startMs: number;
}

/** ある時点で読める範囲 */
export interface ReaderSnapshot {
  /** 記録の頭から、いま読めるバイト数 */
  readableBytes: number;
  /** 読める範囲の先（記録の頭からの秒） */
  readableSec: number;
  /** 録画中ならtrue */
  recording: boolean;
  /** 録画中のとき、読める範囲の先が生放送より何秒前か */
  delaySec: number | null;
}

/** 記録を読む手段によらない、共通の読み手 */
export interface RecordReader {
  /** 読み方（ring、api、file） */
  readonly kind: ReaderKind;
  /** 記録の先頭で分かる情報 */
  head: RecordHead;
  /** いま読める範囲を調べる */
  snapshot: () => Promise<ReaderSnapshot>;
  /** 記録の [startRel, endRel) を流す。読み手が止めたら接続・ファイルを閉じる */
  open: (startRel: number, endRel: number, signal: AbortSignal) => Promise<Readable>;
  /** 記録のrelの位置からlengthバイトだけ読む（途中の位置のPTSを調べる用） */
  peek: (rel: number, length: number, signal: AbortSignal) => Promise<Buffer>;
}

/** 記録が見つからない（上書きで消えた、番号が違う） */
export class RecordGone extends Error {
  /**
   * @param message ログに出す、見つからない理由
   */
  constructor(message: string) {
    super(message);
    this.name = 'RecordGone';
  }
}

/** {@link createRecordReader}の依存 */
export interface RecordReaderDeps {
  /** mirakcのクライアント */
  client: Pick<MirakcClient, 'getRecord' | 'recordStreamUrl'>;
  /** mirakcの録画器の名前 */
  recorder: string;
  /** mirakcの記録のID */
  recordId: number;
  /** リングを直接読める場所。nullならAPIで読む */
  ring: RingLocation | null;
  /** 現在時刻（UNIXミリ秒）を返す関数（試験用） */
  now?: () => number;
  /** 録画中のリングで、APIのsizeより先を見に行く上限（チャンク1つ分より大きく） */
  maxAheadBytes?: number;
}

/**
 * mirakcの記録から、記録の先頭の情報を作る
 *
 * @param record mirakcのtimeshift record
 * @returns 記録の先頭の情報
 */
const toHead = (record: MirakcTimeshiftRecord): RecordHead => ({
  sizeBytes: record.size,
  durationSec: record.duration / 1000,
  recording: record.recording,
  startMs: record.startTime,
});

/**
 * mirakcから記録の最新の状態を取る
 *
 * @param deps mirakcのクライアント、録画器の名前、記録のID
 * @returns mirakcのtimeshift record
 * @throws 記録が見つからないとき（{@link RecordGone}）
 */
async function fetchRecord(deps: RecordReaderDeps): Promise<MirakcTimeshiftRecord> {
  try {
    return await deps.client.getRecord(deps.recorder, deps.recordId);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'status' in error && error.status === 404) {
      throw new RecordGone(`記録${deps.recorder}/${deps.recordId}が見つからない`);
    }
    throw error;
  }
}

/**
 * Rangeの開始のみを付けて読む。mirakcは終端を無視して、記録の終わりまで流すので、長さで打ち切る
 *
 * @param deps mirakcのクライアント、録画器の名前、記録のID
 * @param startRel 記録の頭からの、読み始めるバイト位置
 * @param endRel 記録の頭からの、読み終わるバイト位置（含まない）
 * @param signal 中止のシグナル
 * @returns バイト列のReadable。記録が読めなければ、読み出しの中で{@link RecordGone}を投げる
 */
function openApi(
  deps: RecordReaderDeps,
  startRel: number,
  endRel: number,
  signal: AbortSignal,
): Promise<Readable> {
  const url = deps.client.recordStreamUrl(deps.recorder, deps.recordId);
  const length = endRel - startRel;
  async function* limited(): AsyncGenerator<Buffer> {
    let response;
    try {
      response = await openStream(url, signal, { range: `bytes=${startRel}-` });
    } catch (error) {
      if (error instanceof HttpStatusError && (error.status === 404 || error.status === 416)) {
        throw new RecordGone(`記録の${startRel}バイト目が読めない（HTTP ${error.status}）`);
      }
      throw error;
    }
    let rest = length;
    try {
      for await (const chunk of response as AsyncIterable<Buffer>) {
        if (chunk.length >= rest) {
          yield chunk.subarray(0, rest);
          return;
        }
        rest -= chunk.length;
        yield chunk;
      }
    } finally {
      response.destroy();
    }
  }
  return Promise.resolve(Readable.from(limited(), { objectMode: false }));
}

/**
 * ストリームから、指定の長さまで集めて閉じる
 *
 * @param stream 読み出し元
 * @param length 集めるバイト数
 * @returns 集めたバイト列（足りなければ短くなる）
 */
async function collect(stream: Readable, length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= length) break;
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks).subarray(0, length);
}

/** {@link createStoredRecordReader}の依存 */
export interface StoredRecordReaderDeps {
  /** 読む場所。ファイル全体が1つの記録ならstartPos = 0、fileSize = ファイルの大きさ */
  location: RingLocation;
  /** 記録の大きさ（バイト）。DBの値 */
  sizeBytes: number;
  /** 記録の長さ（秒）。DBの値 */
  durationSec: number;
  /** archiveにコピーしたファイル（file）か、全録から外した局のリング（ring） */
  kind: 'file' | 'ring';
}

/**
 * mirakcがもう知らない記録の読み手：archiveにコピーした放送画質と、全録から外した局のリング。
 * 終わった記録なので、大きさと長さはDBの値で決まり、読める範囲は常に全体（録画中の追いかけはない）。
 *
 * @param deps 読む場所、DBの大きさと長さ、読み方
 * @returns 記録の読み手
 */
export function createStoredRecordReader(deps: StoredRecordReaderDeps): RecordReader {
  const { location, sizeBytes, durationSec, kind } = deps;
  const head: RecordHead = { sizeBytes, durationSec, recording: false, startMs: 0 };
  const snapshot: ReaderSnapshot = {
    readableBytes: sizeBytes,
    readableSec: durationSec,
    recording: false,
    delaySec: null,
  };
  return {
    kind,
    head,
    snapshot: () => Promise.resolve(snapshot),
    open: (startRel, endRel) =>
      Promise.resolve(streamRing(location, startRel, Math.min(endRel, sizeBytes))),
    peek: (rel, length) => readRing(location, rel, Math.min(length, Math.max(0, sizeBytes - rel))),
  };
}

/**
 * 記録の読み手を作る。リングを直接読めるときはリング、読めなければmirakcのAPIで読む
 *
 * @param deps mirakcのクライアント、録画器の名前、記録のID、リングの場所
 * @returns 記録の読み手
 * @throws 記録が見つからないとき（{@link RecordGone}）
 */
export async function createRecordReader(deps: RecordReaderDeps): Promise<RecordReader> {
  const now = deps.now ?? Date.now;
  const head = toHead(await fetchRecord(deps));
  const { ring } = deps;

  const apiSnapshot = (record: MirakcTimeshiftRecord): ReaderSnapshot => ({
    readableBytes: record.size,
    readableSec: record.duration / 1000,
    recording: record.recording,
    delaySec: record.recording
      ? Math.max(0, (now() - (record.startTime + record.duration)) / 1000)
      : null,
  });

  if (ring === null) {
    return {
      kind: 'api',
      head,
      snapshot: async () => apiSnapshot(await fetchRecord(deps)),
      open: (startRel, endRel, signal) => openApi(deps, startRel, endRel, signal),
      peek: async (rel, length, signal) => {
        const controller = new AbortController();
        const onAbort = () => {
          controller.abort();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          return await collect(await openApi(deps, rel, rel + length, controller.signal), length);
        } finally {
          signal.removeEventListener('abort', onAbort);
          controller.abort();
        }
      },
    };
  }

  // 録画中に追いかけるリングの状態：新しいデータが確かめられた最後の位置と、そのTOTの時刻
  const scan: { endRel: number; lastTotMs: number | null } = { endRel: 0, lastTotMs: null };
  return {
    kind: 'ring',
    head,
    snapshot: async () => {
      const record = await fetchRecord(deps);
      const base = apiSnapshot(record);
      if (!record.recording) return base;
      try {
        const found = await scanFreshEnd((rel, length) => readRing(ring, rel, length), {
          fromRel: Math.max(record.size, scan.endRel),
          notBeforeMs: record.startTime,
          lastTotMs: scan.lastTotMs,
          maxAheadBytes: deps.maxAheadBytes ?? 400 * 1024 * 1024,
        });
        scan.endRel = Math.max(scan.endRel, found.endRel);
        scan.lastTotMs = found.lastTotMs ?? scan.lastTotMs;
      } catch {
        // リングが読めなかった周期は、APIのsizeで続ける
        return base;
      }
      const readableBytes = Math.max(record.size, scan.endRel);
      if (scan.lastTotMs === null || readableBytes <= record.size) return base;
      return {
        readableBytes,
        readableSec: Math.max(record.duration / 1000, (scan.lastTotMs - record.startTime) / 1000),
        recording: true,
        delaySec: Math.max(0, (now() - scan.lastTotMs) / 1000),
      };
    },
    open: (startRel, endRel) => Promise.resolve(streamRing(ring, startRel, endRel)),
    peek: (rel, length) => readRing(ring, rel, length),
  };
}

/** {@link createGrowingFileReader}の依存 */
export interface GrowingFileReaderDeps {
  /** 書き込み中のTSファイル（呼び出し側が、保存先の下であることを先に確かめる） */
  path: string;
  /** 現在時刻（UNIXミリ秒）を返す関数（試験用） */
  now?: () => number;
  /** ファイルの末尾から、読まずに残す余白（書きかけのパケットを読まない） */
  marginBytes?: number;
  /** 大きさがこの時間伸びなければ、録画は終わったと見る */
  idleMs?: number;
}

const GROWING_MARGIN_BYTES = 1024 * 1024;
const GROWING_IDLE_MS = 15_000;
const HEAD_PEEK_BYTES = 2 * 1024 * 1024;
const END_PEEK_BYTES = 256 * 1024;
const END_SLICE_BYTES = TS_PACKET * 30;
const alignDown = (bytes: number): number => Math.floor(bytes / TS_PACKET) * TS_PACKET;

/**
 * 録画中に伸びていくTSファイルの読み手（予約の録画の始めから再生）。DBもmirakcも見ず、ファイルだけを見る。
 * 読める範囲は、大きさから末尾の余白を引いて188の倍数に切り下げた所まで。大きさが伸びなくなったら録画は終わりで、
 * 読める範囲はファイルの全体になる（一度終わりと見たら戻さない）。
 *
 * @param deps 書き込み中のTSファイルのパスと、読み方の調整
 * @returns 記録の読み手
 * @throws 頭の映像PTSが読めない間、読める範囲がまだない間（{@link RecordGone}）
 */
export async function createGrowingFileReader(deps: GrowingFileReaderDeps): Promise<RecordReader> {
  const now = deps.now ?? Date.now;
  const margin = deps.marginBytes ?? GROWING_MARGIN_BYTES;
  const idleMs = deps.idleMs ?? GROWING_IDLE_MS;
  // 記録の頭からのバイト位置をそのままファイルの位置にする（折り返しなし）
  const location: RingLocation = {
    tsFile: deps.path,
    startPos: 0,
    fileSize: Number.MAX_SAFE_INTEGER,
  };
  const head: RecordHead = { sizeBytes: 0, durationSec: 0, recording: true, startMs: 0 };

  let firstPts: number | null = null;
  let lastSize = -1;
  let lastChangeAt = now();
  let ended = false;
  let mtimeMs = now();
  let readableBytes = 0;
  let readableSec = 0;

  const statOrGone = async (): Promise<{ size: number; mtimeMs: number }> => {
    try {
      const s = await stat(deps.path);
      return { size: s.size, mtimeMs: s.mtimeMs };
    } catch {
      throw new RecordGone('録画中のファイルが見つからない');
    }
  };

  /**
   * 読める範囲の終わり近くの映像PTSを読む。末尾の窓を、後ろの小さな切れから順に調べる
   *
   * @param readable 読める範囲の終わり（記録の頭からのバイト位置）
   * @returns 映像PTS。見つからなければnull
   */
  async function endPts(readable: number): Promise<number | null> {
    const from = alignDown(Math.max(0, readable - END_PEEK_BYTES));
    const window = await readRing(location, from, readable - from);
    for (let end = window.length; end > 0; end -= END_SLICE_BYTES) {
      const pts = readFirstVideoPts(window.subarray(Math.max(0, end - END_SLICE_BYTES), end));
      if (pts !== null) return pts;
    }
    return null;
  }

  async function refresh(): Promise<void> {
    const file = ended ? { size: lastSize, mtimeMs } : await statOrGone();
    mtimeMs = file.mtimeMs;
    if (file.size !== lastSize) {
      lastSize = file.size;
      lastChangeAt = now();
    } else if (now() - lastChangeAt >= idleMs) {
      ended = true;
    }
    const readable = alignDown(ended ? file.size : Math.max(0, file.size - margin));
    if (readable !== readableBytes && firstPts !== null && readable > 0) {
      const pts = await endPts(readable);
      if (pts !== null) readableSec = Math.max(readableSec, ptsDiffSec(pts, firstPts));
    }
    readableBytes = readable;
    head.sizeBytes = readable;
    head.durationSec = readableSec;
    head.recording = !ended;
  }

  const first = await statOrGone();
  firstPts = readFirstVideoPts(await readRing(location, 0, Math.min(first.size, HEAD_PEEK_BYTES)));
  if (firstPts === null) throw new RecordGone('録画の頭の映像がまだ読めない');
  await refresh();
  if (readableBytes <= 0) throw new RecordGone('録画の読める範囲がまだない');

  return {
    kind: 'file',
    head,
    snapshot: async () => {
      await refresh();
      return {
        readableBytes,
        readableSec,
        recording: !ended,
        delaySec: ended ? null : Math.max(0, (now() - mtimeMs) / 1000),
      };
    },
    open: (startRel, endRel) =>
      Promise.resolve(streamRing(location, startRel, Math.min(endRel, readableBytes))),
    peek: (rel, length) => readRing(location, rel, length),
  };
}
