/**
 * CMのツールを当てる録画を、作業領域に取り出す。logo-check（ロゴの確かめ）とcm-detect（番組ごとの検出）が使う。
 *
 * 全録中の記録は、リングを直接読まず、mirakc Aの`/records/{id}/stream`で取り出す（ツールがファイルの読み直しと
 * シークを使うため）。全録から外した局の記録（ringを渡したとき）は、mirakcがもう知らないので、
 * リング（MIRUNE_RING_ROOTの下のts-fileとdata-file）を直接読んでコピーする。「残す」でコピーした放送画質（archiveを
 * 渡したとき）は、記録が生きていれば記録を先に読み、上書きされていた・大きさが合わない・取り出せなかったときだけ、
 * コピーのファイル（MIRUNE_ARCHIVE_ROOTの下）を読む。予約で録ったDRは{@link fetchReservedFile}でコピーする。
 * 触れるのはmirakc AのAPI、リング、保存先、作業領域のファイル、Redis（録画データの共用の記録）。
 *
 * @see docs/design/cm-detection.md §4.5
 * @see docs/design/cm-detection.md §4.24
 * @see docs/design/cm-detection.md §4.26
 * @module
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CM_COPY_UNREADABLE_ERROR, secondsToPts } from '@mirune/shared/domain';
import { type MirakcClient, MirakcApiError } from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import { ffprobe } from '../../adapters/ffmpeg/ffprobe';
import { HttpStatusError, openStream } from '../../adapters/http-download';
import { ANALYSIS_COPY_REST, yielding } from '../../adapters/paced';
import { locateRecord, streamRing } from '../../adapters/playback/ring';
import { readFirstVideoPts } from '../../adapters/playback/ts-time';
import {
  PathRejected,
  ensureDir,
  freeBytes,
  resolveExistingFileInside,
} from '../../adapters/storage';
import { CmJobFailed } from './common';
import {
  CM_SOURCE_FILE,
  type CmSourceStore,
  claimCmSource,
  cmSourceKey,
  evictCmSources,
  reuseOwnSource,
  writeCmSourceMarker,
} from './shared-source';

/** 作業領域に要る空きの目安（録画の大きさに対する倍率） */
export const CM_WORK_SPACE_FACTOR = 1.2;
/** 映像のPTSを探すために読む頭の長さ（バイト） */
const HEAD_BYTES = 2 * 1024 * 1024;

/** 作業領域の空きが足りない（あとでやり直す） */
export class CmWorkSpaceShort extends Error {
  /**
   * @param needBytes 要る空き（バイト）
   * @param freeBytes 実際の空き（バイト）
   */
  constructor(
    readonly needBytes: number,
    readonly freeBytes: number,
  ) {
    super(`作業領域の空きが足りない（要${needBytes}、空き${freeBytes}）`);
    this.name = 'CmWorkSpaceShort';
  }
}

/** 作業領域に取り出した録画 */
export interface FetchedRecord {
  /** 取り出したファイル（作業領域のsrc.ts）の絶対パス */
  src: string;
  /** ファイルの大きさ（バイト） */
  sizeBytes: number;
  /**
   * 取り出さずに済んだか（docs/design/cm-detection.md §4.22）。own：前の試行が作業領域に残したもの、shared：変換が残したものを
   * 引き取った、null：mirakc Aから取り出した
   */
  reused: 'own' | 'shared' | null;
}

/**
 * 録画のディスクを使い切らない速さで、作業領域にコピーする。
 *
 * @param source コピー元のストリーム
 * @param dest コピー先のファイル
 * @param signal 止めるシグナル
 */
const copyPaced = (source: Readable, dest: string, signal: AbortSignal): Promise<void> =>
  pipeline(source, yielding(ANALYSIS_COPY_REST), createWriteStream(dest), { signal });

/**
 * 記録を読み直して確かめ、作業領域のsrc.tsに取り出す。
 *
 * sourcesがあれば（番組ごとの検出）、取り出す前に、前の試行が作業領域に残したもの、変換が残したものの順に使えるか
 * 確かめ、使えれば取り出さない。取り出したときはマーカーを書き、再試行が使えるようにする。workDirは呼ぶ側が作らなくてよい。
 *
 * @param input 取り出す記録の指定。項目の意味は型のメンバーを参照
 * @returns 取り出したファイルと、取り出さずに済んだかどうか
 * @throws {@link CmJobFailed} 記録が消えている・書きかけ・大きさが違うとき（record_gone）
 * @throws {@link CmWorkSpaceShort} 作業領域の空きが足りないとき
 * @throws Error 取り出した大きさが合わないとき
 */
export async function fetchRecord(input: {
  /** mirakc Aのクライアント */
  client: MirakcClient;
  /**
   * 録画の番号（残した録画データのキー）。なければ（更新の間に積んだ古いジョブ）、残した録画データを使わず、マーカーも書かない
   */
  recordingId?: number;
  /** 読む元の記録（どこから読むか） */
  recorder: string;
  /** 記録の番号 */
  recordId: number;
  /** 作業領域（src.tsの置き先） */
  workDir: string;
  /** 止めるシグナル */
  signal: AbortSignal;
  /** 記録の大きさが、この値と違えば取り出さない（上書きが始まって頭が削られた）。未指定なら見ない */
  expectedSizeBytes?: number;
  /** 録画データの共用の保存先。なければ毎回取り出す */
  sources?: CmSourceStore;
  /** 全録から外した局の記録：リングのファイルと、リングのルートディレクトリ。あれば、records APIは使わない */
  ring?: { tsFile: string; dataFile: string; ringRoot: string };
  /** 「残す」でコピーした放送画質：コピーのファイルと、保存先のルート（MIRUNE_ARCHIVE_ROOT）。記録が読めないときの代わり（expectedSizeBytesが要る） */
  archive?: { path: string; archiveRoot: string };
}): Promise<FetchedRecord> {
  const { client, recorder, recordId, workDir, signal, recordingId } = input;
  const sources = input.sources;
  /**
   * 読めるコピーを探す。保存先の下の通常ファイルで、大きさが放送画質の行の値と同じものだけ読める。
   *
   * @returns コピーのパス。読めなければnull
   */
  const usableCopy = async (): Promise<string | null> => {
    const expected = input.expectedSizeBytes ?? 0;
    if (input.archive === undefined || !(expected > 0)) return null;
    try {
      const path = await resolveExistingFileInside(input.archive.archiveRoot, input.archive.path);
      return (await stat(path)).size === expected ? path : null;
    } catch {
      return null;
    }
  };
  const goneMessage =
    input.archive === undefined ? '記録が上書きされていた' : CM_COPY_UNREADABLE_ERROR;
  let copyPath: string | null = null;
  let record: { size: number; startTime: number; recording: boolean };
  let ringLocation: Awaited<ReturnType<typeof locateRecord>> = null;
  if (input.ring !== undefined) {
    // 大きさは放送画質の行の値（積んだときのもの）。変換と同じ
    if (!((input.expectedSizeBytes ?? 0) > 0)) {
      throw new CmJobFailed('record_gone', '外した局のリングの記録の大きさが分からない');
    }
    try {
      const [tsFile, dataFile] = await Promise.all([
        resolveExistingFileInside(input.ring.ringRoot, input.ring.tsFile),
        resolveExistingFileInside(input.ring.ringRoot, input.ring.dataFile),
      ]);
      ringLocation = await locateRecord({ tsFile, dataFile, recordId });
    } catch (error) {
      if (!(error instanceof PathRejected)) throw error;
    }
    if (ringLocation === null) {
      throw new CmJobFailed('record_gone', '全録から外した局のリングに記録がない');
    }
    record = { size: input.expectedSizeBytes ?? 0, startTime: 0, recording: false };
  } else {
    try {
      record = await client.getRecord(recorder, recordId);
    } catch (error) {
      if (!(error instanceof MirakcApiError && error.status === 404)) throw error;
      copyPath = await usableCopy();
      if (copyPath === null) throw new CmJobFailed('record_gone', goneMessage);
      record = { size: input.expectedSizeBytes ?? 0, startTime: 0, recording: false };
    }
    // 記録が書かれている・大きさが違う（上書きが始まって頭が削られた）ときも、コピーがあればコピーを読む
    if (
      copyPath === null &&
      (record.recording ||
        (input.expectedSizeBytes !== undefined && record.size !== input.expectedSizeBytes))
    ) {
      copyPath = await usableCopy();
      if (copyPath !== null) {
        record = { size: input.expectedSizeBytes ?? 0, startTime: 0, recording: false };
      }
    }
  }
  if (record.recording) throw new CmJobFailed('record_gone', '記録がまだ書かれている');
  if (input.expectedSizeBytes !== undefined && record.size !== input.expectedSizeBytes) {
    throw new CmJobFailed(
      'record_gone',
      `記録の大きさが変わっていた（${record.size} / ${input.expectedSizeBytes}）`,
    );
  }
  const src = join(workDir, CM_SOURCE_FILE);
  // 残した録画データは録画の番号で引く（番号がなければ使わず、マーカーも書かない）
  const shared =
    sources === undefined || recordingId === undefined ? null : { sources, recordingId };
  const match = {
    recordingId: recordingId ?? 0,
    recorder,
    recordId,
    sizeBytes: record.size,
    startTimeMs: record.startTime,
    expectedSizeBytes: input.expectedSizeBytes ?? 0,
  };
  if (shared !== null) {
    if (await reuseOwnSource(workDir, match)) {
      return { src, sizeBytes: record.size, reused: 'own' };
    }
    if (await claimCmSource(shared.sources, match, workDir)) {
      return { src, sizeBytes: record.size, reused: 'shared' };
    }
  }
  await rm(workDir, { recursive: true, force: true });
  await ensureDir(workDir);
  const need = Math.ceil(record.size * CM_WORK_SPACE_FACTOR);
  let free = await freeBytes(workDir);
  if (free < need && sources !== undefined) {
    // 変換が残した録画データ（ほかの番組のもの）を消して空ける。手間を省くためのもので、取り出しを待たせない
    await evictCmSources(
      sources,
      need - free,
      recordingId === undefined ? undefined : cmSourceKey(recordingId),
    );
    free = await freeBytes(workDir);
  }
  if (free < need) throw new CmWorkSpaceShort(need, free);
  if (ringLocation !== null) {
    await copyPaced(streamRing(ringLocation, 0, record.size), src, signal);
  } else if (copyPath !== null) {
    await copyPaced(createReadStream(copyPath), src, signal);
  } else {
    try {
      await copyPaced(
        await openStream(client.recordStreamUrl(recorder, recordId), signal),
        src,
        signal,
      );
    } catch (error) {
      if (!(error instanceof HttpStatusError)) throw error;
      // 取り出している間に上書きされた：コピーがあればコピーを読む
      const copy = await usableCopy();
      if (copy === null) {
        throw new CmJobFailed('record_gone', `記録を取り出せない（HTTP ${error.status}）`);
      }
      await rm(src, { force: true });
      await copyPaced(createReadStream(copy), src, signal);
    }
  }
  const size = (await stat(src)).size;
  if (size !== record.size) {
    // 取り出している間に上書きが始まったか、途中で切れた。再試行で直ることがある
    throw new Error(`取り出した大きさが合わない（${size} / ${record.size}）`);
  }
  if (shared !== null) {
    // 再試行（workerの停止のあとを含む）が取り出しを省けるようにマーカーを書く。ほかのマシンが同じ記録の録画データを
    // 残していれば、もう要らないので記録を消す（持ち主の片づけが消す）
    await writeCmSourceMarker(workDir, {
      ...match,
      keptAtMs: (shared.sources.now ?? Date.now)(),
      worker: shared.sources.worker,
      minFreePercent: 0,
    });
    await shared.sources.redis.del(redisKeys.cmSource(shared.recordingId)).catch(() => undefined);
  }
  return { src, sizeBytes: size, reused: null };
}

/**
 * 予約で録ったDR（放送画質がrecorded）のファイルを、作業領域のsrc.tsにコピーする（docs/design/cm-detection.md §4.27）。
 * 全録の記録ではないので、mirakc Aは見ない。保存先（MIRUNE_ARCHIVE_ROOT）の下の通常ファイルで、大きさが放送画質の行の値と
 * 同じでなければ、読めない（record_gone）。索引（dtvindex）が元のファイルの隣に出るので、保存先では読まず、コピーして読む。
 * 録画データの共用（docs/design/cm-detection.md §4.22）はしない：ファイルがそのまま残るので、変換も検出もそれぞれ読めばよい。
 *
 * @param input コピーするファイルの指定。項目の意味は型のメンバーを参照
 * @returns コピーしたファイル（reusedは常にnull）
 * @throws {@link CmJobFailed} ファイルがない・保存先の外・大きさが違うとき（record_gone）
 * @throws {@link CmWorkSpaceShort} 作業領域の空きが足りないとき
 * @throws Error コピーした大きさが合わないとき
 */
export async function fetchReservedFile(input: {
  /** 予約で録ったDRのファイル（保存先の下） */
  path: string;
  /** 保存先のルート（MIRUNE_ARCHIVE_ROOT） */
  archiveRoot: string;
  /** 作業領域（src.tsの置き先） */
  workDir: string;
  /** 止めるシグナル */
  signal: AbortSignal;
  /** ファイルの大きさがこの値と違えば読まない（差し替わった・書きかけ）。未指定なら見ない */
  expectedSizeBytes?: number;
}): Promise<FetchedRecord> {
  const { workDir, signal } = input;
  let file: string;
  let size: number;
  try {
    file = await resolveExistingFileInside(input.archiveRoot, input.path);
    size = (await stat(file)).size;
  } catch (error) {
    if (!(error instanceof PathRejected) && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
    throw new CmJobFailed('record_gone', '予約で録ったDRのファイルが見つからない');
  }
  if (input.expectedSizeBytes !== undefined && size !== input.expectedSizeBytes) {
    throw new CmJobFailed(
      'record_gone',
      `予約で録ったDRの大きさが変わっていた（${size} / ${input.expectedSizeBytes}）`,
    );
  }
  const src = join(workDir, CM_SOURCE_FILE);
  await rm(workDir, { recursive: true, force: true });
  await ensureDir(workDir);
  const need = Math.ceil(size * CM_WORK_SPACE_FACTOR);
  const free = await freeBytes(workDir);
  if (free < need) throw new CmWorkSpaceShort(need, free);
  await copyPaced(createReadStream(file), src, signal);
  const copied = (await stat(src)).size;
  if (copied !== size) {
    throw new Error(`写した大きさが合わない（${copied} / ${size}）`);
  }
  return { src, sizeBytes: copied, reused: null };
}

/**
 * ファイルの頭から最初の映像のPTSを読む。
 *
 * @param path 録画のファイル
 * @returns 最初の映像のPTS。見つからなければnull
 */
async function readHeadVideoPts(path: string): Promise<number | null> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
    return readFirstVideoPts(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** 取り出した録画の時刻の原点（いずれも90 kHzのPTS） */
export interface RecordOrigins {
  /**
   * 区間の原点：記録の頭の最初の映像PTS。join_logo_scpのフレーム番号の0は最初の映像のフレームなので、区間の
   * ミリ秒はここから数える（format.start_timeから数えると、境界が音声の先行分だけ早く出る）
   */
  originPts: number;
  /** DR（放送画質）の再生の原点：記録の頭の最初の映像PTS（docs/design/playback.md §9.3。DRの再生が0秒とする時刻）。originPtsと同じ */
  playOriginPts: number;
  /** ffmpegの0秒（format.start_time、映像と音声の早い方）のPTS。ffmpegの`-ss`で録画の場面を切り出すときの基準 */
  startTimePts: number;
}

/**
 * 取り出した録画の、区間の原点と再生の原点を読む（docs/design/cm-detection.md §4.5の3、docs/design/cm-detection.md §4.6）。
 *
 * @param ffprobePath ffprobeの実行ファイルのパス
 * @param src 取り出した録画のファイル
 * @param logFile ffprobeのログの出力先。省略するとログを残さない
 * @returns 区間の原点、再生の原点、ffmpegの0秒のPTS
 * @throws {@link CmJobFailed} 頭の映像の時刻またはstart_timeが読めないとき（tool_failed）
 */
export async function readRecordOrigins(
  ffprobePath: string,
  src: string,
  logFile?: string,
): Promise<RecordOrigins> {
  const videoPts = await readHeadVideoPts(src);
  if (videoPts === null) throw new CmJobFailed('tool_failed', '録画の頭の映像の時刻が読めない');
  const probe = await ffprobe(ffprobePath, src, logFile === undefined ? {} : { logFile });
  if (probe.startTimeSec === null) {
    throw new CmJobFailed('tool_failed', '録画の頭の時刻（start_time）が読めない');
  }
  return {
    originPts: videoPts,
    playOriginPts: videoPts,
    startTimePts: secondsToPts(probe.startTimeSec),
  };
}

/**
 * 変換済みのファイルの再生の原点（ffprobeのformat.start_time）を読む（docs/design/cm-detection.md §4.5の7）。
 *
 * @param ffprobePath ffprobeの実行ファイルのパス
 * @param path 変換済みのファイル
 * @param logFile ffprobeのログの出力先。省略するとログを残さない
 * @returns 再生の原点のPTS。読めなければnull
 */
export async function readConvertedOrigin(
  ffprobePath: string,
  path: string,
  logFile?: string,
): Promise<number | null> {
  try {
    const probe = await ffprobe(ffprobePath, path, logFile === undefined ? {} : { logFile });
    return probe.startTimeSec === null ? null : secondsToPts(probe.startTimeSec);
  } catch {
    return null;
  }
}
