/**
 * ロゴ作りのジョブ（logo-frames、logo-scan、logo-check）が共通に使う設定・例外・記録の読み手。
 *
 * 呼び出すのはcm-logo・cm-logo-frameキューを処理するencoderのジョブ（`@mirune/shared/queue`の`CmLogoPayload`）。
 * DBは見ないので、別のマシンでも動く。触れるのはRedis（ロゴのデータ）、ファイルシステム（画像のディレクトリ、作業領域、
 * リング、保存先）、mirakc AのAPI。
 *
 * @see docs/design/cm-detection.md §4.3
 * @module
 */
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { MirakcClient } from '@mirune/shared/mirakc';
import type {
  CmLogoFailure,
  CmLogoPayload,
  CmRecordSource,
  RegistryPayload,
} from '@mirune/shared/queue';
import type { LowPriorityTools } from '../../adapters/cm/priority';
import {
  type RecordReader,
  RecordGone,
  createRecordReader,
  createStoredRecordReader,
} from '../../adapters/playback/record-reader';
import { type RingLocation, locateRecord } from '../../adapters/playback/ring';
import { ensureDir, resolveExistingFileInside, resolveInside } from '../../adapters/storage';
import type { CmToolchain } from '../../adapters/toolchain';
import { timeshiftClient } from '../../adapters/timeshift-client';

/** ロゴ作りのジョブが使うディレクトリの設定 */
export interface CmJobConfig {
  /** 作業領域のルート（MIRUNE_WORK_DIR） */
  workDir: string;
  /** ツールのログのディレクトリ */
  logDir: string;
  /** 画像のディレクトリのルート（MIRUNE_ARCHIVE_ROOT）。payloadの保存先はこの下でなければならない */
  archiveRoot: string;
  /** 全録のリングのディレクトリ（同じマシンにあれば直接読む） */
  ringRoot: string;
}

/** ロゴ作りのジョブに渡す依存（外部ツール、Redis、キュー、設定、停止のシグナル） */
export interface CmJobDeps {
  /** ffmpegの実行ファイルのパス */
  ffmpeg: string;
  /** 区間の原点（format.start_time）を読む */
  ffprobe: string;
  /** CMのツール一式 */
  cm: CmToolchain;
  /** ツールを低い優先度で動かすためのコマンド */
  priority: LowPriorityTools;
  /** 結果を積むregistryキュー */
  registry: Pick<Queue<RegistryPayload>, 'add'>;
  /** ロゴのデータ（.lgd）を読み書きするRedis */
  redis: Pick<Redis, 'getBuffer' | 'set'>;
  config: CmJobConfig;
  log: Logger;
  /** 止めるシグナル（workerの停止、画面の「中止」） */
  signal: AbortSignal;
  /** テストで差し替える。既定はpayloadのURLへの本物のクライアント */
  createClient?: (baseUrl: string) => MirakcClient;
  /** 現在時刻（ミリ秒）。テストで差し替える */
  now?: () => number;
}

/** BullMQのジョブのうち、ロゴ作りの処理が使う部分 */
export interface CmJob {
  /** ジョブのid */
  id: string;
  /** 進み具合を記録する */
  updateProgress: (progress: Record<string, unknown>) => Promise<void>;
}

/**
 * 失敗を理由つきで終える。encoderがregister-cm-failedにして登録し、再試行しない。
 *
 * @see {@link CmLogoFailure}
 */
export class CmJobFailed extends Error {
  /**
   * @param reason 失敗の理由
   * @param message 失敗の説明
   */
  constructor(
    readonly reason: CmLogoFailure,
    message: string,
  ) {
    super(message);
    this.name = 'CmJobFailed';
  }
}

/** 進み具合を記録する間隔 */
export const CM_PROGRESS_INTERVAL_MS = 2_000;

/**
 * ロゴの画像を置くディレクトリ（<保存先>/cm-logos/<局のid>/<ロゴのid>/）を作って返す。MIRUNE_ARCHIVE_ROOTの下だけを許す。
 *
 * @param payload ロゴ作りのペイロード
 * @param archiveRoot 保存先のルート（MIRUNE_ARCHIVE_ROOT）
 * @returns 画像のディレクトリの絶対パス
 * @throws {@link CmJobFailed} 保存先がarchiveRootの外にあるとき
 */
export async function imageDirOf(payload: CmLogoPayload, archiveRoot: string): Promise<string> {
  const root = resolve(archiveRoot);
  const target = resolve(payload.targetStorage.path);
  if (target !== root && !target.startsWith(`${root}/`)) {
    throw new CmJobFailed(
      'tool_failed',
      `保存先 ${payload.targetStorage.path} がMIRUNE_ARCHIVE_ROOT（${root}）の外にある`,
    );
  }
  const dir = resolveInside(target, `cm-logos/${payload.channelId}/${payload.logoId}`);
  await ensureDir(dir);
  return dir;
}

/**
 * 作業領域（work/cm-logo-<ロゴのid>-<種類>/）のパス。
 *
 * @param config ディレクトリの設定
 * @param payload ロゴ作りのペイロード
 * @returns 作業領域の絶対パス
 */
export const workDirOf = (config: CmJobConfig, payload: CmLogoPayload): string =>
  resolveInside(config.workDir, `cm-logo-${payload.logoId}-${payload.kind}`);

/**
 * 記録のリング上の位置を探す。このマシンにリングがない、または読めないときはnull。
 *
 * @param config ディレクトリの設定
 * @param source 記録の指定
 * @returns リング上の位置。読めなければnull
 */
async function locate(config: CmJobConfig, source: CmRecordSource): Promise<RingLocation | null> {
  if (source.ring === undefined || source.recordId === undefined) return null;
  try {
    const [tsFile, dataFile] = await Promise.all([
      resolveExistingFileInside(config.ringRoot, source.ring.tsFile),
      resolveExistingFileInside(config.ringRoot, source.ring.dataFile),
    ]);
    return await locateRecord({ tsFile, dataFile, recordId: source.recordId });
  } catch {
    // このマシンにリングがない（PathRejected）、または読めないときは、APIで読む
    return null;
  }
}

/**
 * 予約で録ったDR（file）の読み手を作る。保存先（MIRUNE_ARCHIVE_ROOT）の下の通常ファイルで、大きさが放送画質の行の値と同じものだけ
 * 読む（外・ない・大きさ違いはrecord_gone。docs/design/cm-detection.md §4.28）。場面の切り出しと解析は、ffmpegに流し込むだけで索引を
 * 作らないので、コピーせずに保存先から直接読む
 *
 * @param config ディレクトリの設定
 * @param source 記録の指定（fileを持つもの）
 * @returns 記録の読み手
 * @throws {@link CmJobFailed} ファイルがない・保存先の外・大きさが違うとき（record_gone）
 */
async function openReservedFile(
  config: CmJobConfig,
  source: CmRecordSource & { file: { path: string } },
): Promise<RecordReader> {
  let path: string;
  let size: number;
  try {
    path = await resolveExistingFileInside(config.archiveRoot, source.file.path);
    size = (await stat(path)).size;
  } catch {
    throw new CmJobFailed('record_gone', '予約で録ったDRのファイルが見つからない');
  }
  if (size !== source.expectedSizeBytes) {
    throw new CmJobFailed(
      'record_gone',
      `予約で録ったDRの大きさが変わっていた（${size} / ${source.expectedSizeBytes}）`,
    );
  }
  return createStoredRecordReader({
    location: { tsFile: path, startPos: 0, fileSize: size },
    sizeBytes: size,
    durationSec: source.durationMs / 1000,
    kind: 'file',
  });
}

/**
 * 記録の読み手を作る。同じマシンならリング、なければmirakc AのAPIから読む。
 *
 * @param deps ロゴ作りの依存
 * @param payload ロゴ作りのペイロード
 * @param source 記録の指定
 * @returns 記録の読み手
 * @throws {@link CmJobFailed} 記録が消えている・書きかけ（record_gone）、指定がない（tool_failed）とき
 */
export async function openSource(
  deps: CmJobDeps,
  payload: CmLogoPayload,
  source: CmRecordSource,
): Promise<RecordReader> {
  if (source.file !== undefined) {
    return openReservedFile(deps.config, { ...source, file: source.file });
  }
  if (source.recorder === undefined || source.recordId === undefined) {
    throw new CmJobFailed('tool_failed', '読む録画の指定がない（記録の番号もファイルもない）');
  }
  const client = (deps.createClient ?? ((baseUrl: string) => timeshiftClient(baseUrl)))(
    payload.mirakcABaseUrl,
  );
  try {
    const reader = await createRecordReader({
      client,
      recorder: source.recorder,
      recordId: source.recordId,
      ring: await locate(deps.config, source),
    });
    if (reader.head.recording) {
      throw new CmJobFailed('record_gone', '記録がまだ書かれている');
    }
    return reader;
  } catch (error) {
    if (error instanceof RecordGone) throw new CmJobFailed('record_gone', error.message);
    throw error;
  }
}

/**
 * ペイロードのmirakc Aに向けたクライアントを作る。
 *
 * @param deps ロゴ作りの依存（createClientで差し替えられる）
 * @param payload ロゴ作りのペイロード
 * @returns mirakc APIのクライアント
 */
export const mirakcClientOf = (deps: CmJobDeps, payload: CmLogoPayload): MirakcClient =>
  (deps.createClient ?? ((baseUrl: string) => timeshiftClient(baseUrl)))(payload.mirakcABaseUrl);
