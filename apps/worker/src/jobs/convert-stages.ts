/**
 * 変換ジョブ1本の段階（準備、コピー、元の検査、変換、検証、配置、結果の組み立て、後始末）。
 *
 * キュー`convert`・`convert-urgent`・`convert-ring`のジョブ（ペイロードは`@mirune/shared/queue`の`ConvertPayload`）を、
 * convert.tsのrunConvertが段階の順に呼ぶ。ジョブを積む側はcoordinator（`roles/coordinator/convert-jobs.ts`）。
 * 作業領域にsrc.ts・出来上がりのTS・サムネイルを作り、ffprobe・tsreplace・エンコーダー・tsreadexを呼び出す。
 * 出来上がりは保存先（archive）へ移し、登録（registry）を頼む結果を返す。
 * 録画データは、全録のmirakc（records API）、全録から外した局のring、予約で録ったDRまたは「残す」のコピーのファイルから読む。
 *
 * 再試行：ジョブの`attempts`の範囲で、前の失敗の種類に応じて次の試行の形を決める（直接読みとコピーする形の切り替え）。
 * コピーが済んだマーカーがあれば、次の試行はコピーを省く。mirakcにつながらない、空きが足りないなどは{@link RetryLater}で、
 * 試行を使わずにあとでやり直す。再試行しても同じ結果になる失敗（元の映像がない、暗号のまま）は`UnrecoverableError`で止める。
 *
 * @see docs/design/convert-direct.md §5
 * @see docs/design/skeleton.md §4
 * @module
 */
import { appendFile, copyFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import { type MediaSection, sectionsMatchFile, sectionsMetaPath } from '@mirune/shared/playback';
import { STORAGE_MARKER_RETRY_MS } from '../adapters/storage-marker';
import {
  type ConvertPayload,
  type ConvertRingSource,
  type RegisterConvertedResult,
  fileSourceOf,
  ringSourceOf,
  timeshiftSourceOf,
} from '@mirune/shared/queue';
import {
  CONVERT_RECORD_GONE,
  COPY_FILE_GONE,
  GPU_LOST_RETRY_MS,
  UNDECODED_MIN_MEDIA_PUSI,
  UNDECODED_SOURCE_REASON,
  isGpuInputReadFailure,
  isUndecodedSource,
  liveOverwriteAtMs,
  secondsToPts,
  thumbnailSeekSec,
} from '@mirune/shared/domain';
import { MirakcApiError, type MirakcClient } from '@mirune/shared/mirakc';
import { countVideoDecodeErrors, thumbnail } from '../adapters/ffmpeg/ffmpeg';
import { type ProbeResult, ffprobe } from '../adapters/ffmpeg/ffprobe';
import { HttpStatusError, downloadToFile, openStream } from '../adapters/http-download';
import { makeFifo, releaseFifoWriter } from '../adapters/fifo';
import { runChecked } from '../adapters/process/run';
import {
  type MoveResult,
  ensureDir,
  freeBytes,
  isEnoSpace,
  moveFile,
  resolveInside,
} from '../adapters/storage';
import { type RingLocation, locateRecord, streamRing } from '../adapters/playback/ring';
import { type ConvertMode, batchInvocation, twoStageInvocations } from '../adapters/tsreplace';
import {
  estimateProgress,
  expectedOutputFrames,
  parseEncoderProgress,
} from '../adapters/encoders/progress';
import { decoderFor } from '../adapters/encoders/nvencc';
import type { NvencDecoder, VideoEncoder } from '../adapters/encoders/types';
import type { Toolchain } from '../adapters/toolchain';
import { hasKeyframe, inspectFile, type TsInspection } from '../adapters/tsinspect';
import {
  type PartProgress,
  appendFileTo,
  closingPacket,
  copyRange,
  planSegments,
  splitProgress,
} from './convert-split';
import { evictCmSources, keepCmSource, wouldKeepCmSource } from './cm/shared-source';
import { stripDataBroadcast } from './strip-data-broadcast';
import { type VerifyResult, verifyConversion } from './verify-conversion';
import { timeshiftClient } from '../adapters/timeshift-client';
import {
  DIRECT_HEAD_BYTES,
  DIRECT_WORK_SPACE_FACTOR,
  DirectPump,
  DirectSourceError,
  durationFromEnds,
  hasDirectMargin,
  isConsequenceOfToolExit,
  isMirakcUnreachable,
  inspectBuffer,
  readHead,
} from './convert-direct';
import {
  EXTRACTED_MARKER,
  type ExtractedMarker,
  RetryLater,
  type SourceInfo,
  canReuseSource,
  fileSourcePath,
  locateRingSource,
  replaceWithRedecoded,
  requireStorageMarker,
  sourceKeyOf,
} from './convert-source';
import { errorsInProgram, gpuLostDetail, summarize } from './convert-diagnostics';
import type { ConvertConfig, ConvertDeps, ConvertJob } from './convert';

/** 作業領域に要る空きの目安：元の大きさの倍率（元 + 変換後 + 余裕） */
export const WORK_SPACE_FACTOR = 2.5;
const MINUTE = 60_000;

/** 段階ごとの秒数（metricsに残す） */
export type Timings = Record<string, number>;

/** 変換の前に調べた元の情報（ffprobeと、TSの検査） */
export interface SourceCheck {
  probe: ProbeResult;
  inspection: TsInspection;
}

/** 直接読みの準備ができた元：流しながら検査する流し込みと、流れの頭のffprobeの結果 */
export interface DirectPlan {
  pump: DirectPump;
  headProbe: ProbeResult;
  /** tsreplaceが読むFIFO（一時ディレクトリ） */
  fifo: string;
}

/** 変換の進み具合を記録する間隔。画面の更新（5〜10秒）に合わせ、書き込みを増やさない */
export const PROGRESS_INTERVAL_MS = 5_000;
/**
 * 変換のツールが何も出さずにこれだけ続いたら、固まったとみなす。全体の時間では切らない：ソフトウェアの変換は、遅いCPUでは
 * 番組の何倍もかかる
 */
const CONVERT_IDLE_TIMEOUT_MS = 30 * 60_000;

/** 解像度が途中で変わる録画を分けて変換したときの記録（metricsに残す） */
export interface SplitInfo {
  parts: number;
  dropped: number;
  formats: string[];
  /** つないだファイルの中の区間のバイト範囲など。再生側へ、実体の隣の.sections.jsonで渡す。長さを読めなければnull */
  sections: MediaSection[] | null;
}

/** 段階をまたいで変わる、1回の試行の状態 */
export interface ConvertState {
  /** コピーが済んで、マーカーが置かれている（この試行でコピーした、または前の試行のものを使う）か */
  extracted: boolean;
  /** GPUを見失って待ちに戻した（コピーが済んでいれば、作業領域を残して次の試行がコピーを省く） */
  gpuLost: boolean;
  /** 予約で録ったDRのファイル（元がファイル。docs/design/reservation.md §3.4）。なければ全録の記録 */
  sourceFile: string | null;
  /** コピーのマーカーのキーに使う元。全録の記録が使えず、残すのコピーから変換するときは、コピー（ファイル）に替わる */
  keyed: ConvertPayload;
  /** 全録から外した局のリングの場所（準備の段で決める） */
  ringLocation: RingLocation | null;
  /** 解像度が途中で変わる録画を分けて変換したときの記録（metricsに残す）。分けなければnull */
  splitInfo: SplitInfo | null;
  /** 直接読みで、流しながらsrc.tsも最後まで書けたか（大きさも元と合う）。合わなければコピーは捨てる */
  directCopied: boolean;
  /** 全録の記録が、積んだときより小さい（頭が上書きで切り詰められている） */
  cropped: boolean;
  /** 直接読みにしなかった理由（metricsに残す。直接読みにした、または対象外なら空） */
  directSkipped: string;
  /** 直接読みの準備ができた元（後始末のため、段階の外で持つ） */
  directPlan: DirectPlan | null;
}

/** 変換ジョブ1本の、段階が共有する値。試行の始めに決まり、stateのほかは変わらない */
export interface ConvertContext {
  deps: ConvertDeps;
  payload: ConvertPayload;
  job: ConvertJob;
  config: ConvertConfig;
  toolchain: Toolchain;
  /** 再試行を使い切る最後の試行で、ソフトウェアのエンコーダーに切り替えたか */
  useFallback: boolean;
  /** この試行で使うエンコーダー */
  encoder: VideoEncoder;
  timeshiftSource: { recorder: string; recordId: number } | null;
  ringSource: ConvertRingSource | null;
  log: Logger;
  /** CMの位置を調べるために録画データを残すときのキー。残さない元ならnull */
  cmKey: { recorder: string; recordId: number } | null;
  now: () => number;
  /** 段階ごとの秒数（metricsに残す） */
  timings: Timings;
  /** 段階の始めと終わりを記録し、かかった秒数をtimingsに残す */
  stage: <T>(name: string, body: () => Promise<T>) => Promise<T>;
  logFile: string;
  workDir: string;
  src: string;
  out: string;
  video: string;
  thumb: string;
  directAbandoned: boolean;
  lastResort: boolean;
  mode: ConvertMode;
  readBySoftware: boolean;
  decoder: NvencDecoder;
  /** この試行で実際に使う読み方（metricsに残す） */
  decoderUsed: 'software' | 'avhw' | 'avsw';
  /** 変換版を置く場所 */
  dest: string;
  client: MirakcClient;
  startedAt: number;
  state: ConvertState;
}

/** 準備の段で確かめた元 */
export interface PreparedSource extends SourceInfo {
  /** 前の試行のコピーを使う */
  reuse: boolean;
  /** 直接読みにする */
  direct: boolean;
  /** 直接読みで、流しながらsrc.tsも書く */
  copy: boolean;
}

/** 変換の外部コマンドに渡す、エンコーダーの指定と進み具合の受け口 */
interface EncodeEnv {
  context: Parameters<typeof batchInvocation>[2];
  onStderrLine: (line: string) => void;
  signalOption: { signal?: AbortSignal };
  /** 分けて変換しているとき、いまの部分の位置づけ（進み具合を全体の割合に直す）と、その部分の見込みのフレーム数 */
  part: { progress: PartProgress | null; frames: number | null };
}

/** 検証の結果と、出来上がりのffprobe・TSの検査 */
export type Verification = VerifyResult & { probe: ProbeResult; inspection: TsInspection };

/** 登録を頼む結果を組み立てる材料 */
export interface BuiltFrom {
  record: PreparedSource;
  source: SourceCheck;
  verification: Verification;
  moved: MoveResult;
  hasThumbnail: boolean;
  directPlan: DirectPlan | null;
}

/**
 * mirakcにつながらない間は、試行を使わず、あとでやり直す
 *
 * @returns 1分後に再試行させる{@link RetryLater}
 */
function unreachableLater(): RetryLater {
  return new RetryLater('全録のmirakcにつながらない', MINUTE);
}

/**
 * 作業領域の空きがneed以上になるまで、CMのために残した録画データを消して空ける。足りなければあとでやり直す
 *
 * @param ctx この試行の段階が共有する値
 * @param need 必要な空き（バイト）
 * @throws {@link RetryLater} 空きが足りないとき
 */
async function ensureFree(ctx: ConvertContext, need: number): Promise<void> {
  const { deps, workDir } = ctx;
  let free = await freeBytes(workDir);
  if (free < need && deps.cmSources !== undefined) {
    // CMの位置を調べるために残した録画データは、手間を省くためのもの。変換を待たせないよう消して空ける
    await evictCmSources(deps.cmSources, need - free);
    free = await freeBytes(workDir);
  }
  if (free < need)
    throw new RetryLater(`作業領域の空きが足りない（要${need}、空き${free}）`, 5 * MINUTE);
}

/**
 * 試行の始めに、段階が共有する値を決める。保存先がMIRUNE_ARCHIVE_ROOTの外なら失敗にし、保存先のマーカーがなければ
 * あとでやり直す（どちらも作業領域に触れる前）
 *
 * @param deps 変換ジョブの依存
 * @param payload 変換のペイロード
 * @param job 処理中のジョブ
 * @returns 段階が共有する値
 * @throws {@link UnrecoverableError} 保存先がMIRUNE_ARCHIVE_ROOTの外のとき。{@link RetryLater} 保存先のマーカーがないとき
 */
export async function createConvertContext(
  deps: ConvertDeps,
  payload: ConvertPayload,
  job: ConvertJob,
): Promise<ConvertContext> {
  const { config, toolchain } = deps;
  // 再試行を使い切る最後の試行で、切り替えが入ならソフトウェアで変換する（元の映像のせいで失敗し続けているときは、
  // 同じ結果になるだけで、害はない）
  const useFallback =
    deps.fallbackEncoder !== undefined &&
    deps.encoder.id !== deps.fallbackEncoder.id &&
    job.maxAttempts !== undefined &&
    job.attemptsMade + 1 >= job.maxAttempts;
  const encoder =
    useFallback && deps.fallbackEncoder !== undefined ? deps.fallbackEncoder : deps.encoder;
  const timeshiftSource = timeshiftSourceOf(payload);
  const fileSource = fileSourceOf(payload);
  const ringSource = ringSourceOf(payload);
  const log = deps.log.child({
    jobId: job.id,
    mediaId: payload.mediaId,
    programId: payload.programId,
    ...(timeshiftSource ?? {
      source: fileSource?.relPath ?? (ringSource === null ? undefined : 'ring'),
    }),
  });
  // CMの位置を調べるために録画データを残すときのキー。元がファイル（予約で録ったDR）のときは残さない（読む元が全録の記録でないため）。
  // 全録から外した局のリングからの変換も、録画の番号（payload.recordingId）をキーに残す
  const cmKey =
    timeshiftSource ??
    (ringSource !== null && payload.recorder !== undefined
      ? { recorder: payload.recorder, recordId: ringSource.recordId }
      : null);
  const now = deps.now ?? Date.now;
  const timings: Timings = {};
  const stage = async <T>(name: string, body: () => Promise<T>): Promise<T> => {
    const t0 = now();
    log.info({ stage: name }, '段階を始める');
    try {
      return await body();
    } finally {
      const seconds = (now() - t0) / 1000;
      timings[name] = Math.round(seconds * 10) / 10;
      log.info({ stage: name, seconds }, '段階が終わった');
    }
  };

  const logFile = join(config.logDir, 'jobs', `${job.id}.log`);
  const workDir = join(config.workDir, String(payload.mediaId));
  const src = join(workDir, 'src.ts');
  const out = join(workDir, 'out.ts');
  const video = join(workDir, 'video.ts');
  const thumb = join(workDir, 'out.jpg');
  // docs/design/convert-direct.md §5（判定の表）。次の試行の形は、前の失敗の種類で決まる。
  // - 元の側の問題（directDisabledがある）：コピーする形（一括）。さらにツールで落ちたら、次はコピーする形の2段階
  // - 変換のツールの失敗（GPUの見失い、停止、取り消しを含む）：直接読み（一括）のままやり直す
  // - ツールの失敗が2回続いたあとの試行：コピーする形の2段階（最後の救済。ソフトウェアに切り替える試行と同じ）
  const directAbandoned = payload.directDisabled !== undefined;
  const toolFailuresInARow = directAbandoned ? 0 : job.attemptsMade;
  const lastResort = config.directRead === true && !directAbandoned && toolFailuresInARow >= 2;
  const copyAfterSwitch =
    directAbandoned && job.attemptsMade > (payload.directDisabledAt ?? job.attemptsMade) + 1;
  const copyMode = config.directRead !== true && job.attemptsMade > 0;
  const mode: ConvertMode =
    config.mode === 'auto'
      ? lastResort || copyAfterSwitch || copyMode
        ? 'two-stage'
        : 'batch'
      : config.mode;
  // 元の映像の読み方（デコーダー）の既定はNVDEC（avhw）。元の映像の読み取りで止まった失敗は、同じ引数では必ず同じ所で止まる。
  // 前の試行の失敗（再試行）か、前のジョブの失敗（画面の「変換をやり直す」）がNVDECでの読み取りの失敗なら、
  // 予備としてCPU（avsw、libavcodec）で読む（NVDECが読めない録画をlibavcodecが読める場合に備える）。
  // インターレース解除bobはNVDECの機能なので、avswには切り替えない。
  // 設定で読み方を固定しているとき（auto以外）は、その指定を優先する
  const readBySoftware =
    encoder.id !== 'software' &&
    config.decoder === 'auto' &&
    payload.profileSnapshot.deinterlace !== 'bob' &&
    (payload.inputReadFailed === true || isGpuInputReadFailure(job.previousError));
  const decoder: NvencDecoder = readBySoftware ? 'avsw' : config.decoder;
  /** この試行で実際に使う読み方（metricsに残す） */
  const decoderUsed = encoder.id === 'software' ? 'software' : decoderFor(decoder);

  // 保存先はMIRUNE_ARCHIVE_ROOTの下だけ（設定の誤りや不正なペイロードで別の場所へ書かない）
  const archiveRoot = resolve(config.archiveRoot);
  if (
    resolve(payload.targetStorage.path) !== archiveRoot &&
    !resolve(payload.targetStorage.path).startsWith(`${archiveRoot}/`)
  ) {
    throw new UnrecoverableError(
      `保存先 ${payload.targetStorage.path} がMIRUNE_ARCHIVE_ROOT（${archiveRoot}）の外にある`,
    );
  }
  const dest = resolveInside(payload.targetStorage.path, payload.targetRelPath);
  // 変換済みの保存先のディスクが外れているあいだは、始めない（読む元のファイルが見えないのを「消された」と見なさない）
  await requireStorageMarker(deps.storageGuard, 'archive', log);
  // 根の下に足した保存先（別のディスク）は、その保存先のマーカーも確かめる（外れたら、親のディスクの空のディレクトリへ書かない）
  if (
    deps.storageGuard !== undefined &&
    !(await deps.storageGuard.checkSubStorage(payload.targetStorage.path))
  ) {
    log.warn({ path: payload.targetStorage.path }, '足した保存先の目印がないので、書かない');
    throw new RetryLater(
      `録画用のディスクが見つからない（足した保存先 ${payload.targetStorage.path}）`,
      STORAGE_MARKER_RETRY_MS,
    );
  }

  const client = (deps.createClient ?? ((baseUrl: string) => timeshiftClient(baseUrl)))(
    payload.mirakcABaseUrl,
  );
  const startedAt = now();
  const state: ConvertState = {
    extracted: false,
    gpuLost: false,
    sourceFile: fileSource === null ? null : fileSourcePath(config.archiveRoot, fileSource),
    keyed: payload,
    ringLocation: null,
    splitInfo: null,
    directCopied: false,
    cropped: false,
    directSkipped: '',
    directPlan: null,
  };
  return {
    deps,
    payload,
    job,
    config,
    toolchain,
    useFallback,
    encoder,
    timeshiftSource,
    ringSource,
    log,
    cmKey,
    now,
    timings,
    stage,
    logFile,
    workDir,
    src,
    out,
    video,
    thumb,
    directAbandoned,
    lastResort,
    mode,
    readBySoftware,
    decoder,
    decoderUsed,
    dest,
    client,
    startedAt,
    state,
  };
}

/**
 * 1準備：元の大きさと始まりを確かめ、コピーを省けるか、直接読みにするかを決め、作業領域の空きを確かめる
 *
 * @param ctx この試行の段階が共有する値
 * @returns 確かめた元の情報（コピーを省くか、直接読みにするかを含む）
 */
export async function prepareSource(ctx: ConvertContext): Promise<PreparedSource> {
  const {
    deps,
    payload,
    config,
    encoder,
    timeshiftSource,
    ringSource,
    log,
    cmKey,
    now,
    stage,
    workDir,
    src,
    out,
    video,
    thumb,
    directAbandoned,
    lastResort,
    mode,
    client,
    state,
  } = ctx;
  return stage('prepare', async () => {
    let record: SourceInfo;
    if (state.sourceFile !== null) {
      let info;
      try {
        info = await stat(state.sourceFile);
      } catch {
        throw new UnrecoverableError('変換の元のファイルがない（消された）');
      }
      if (!info.isFile() || info.size <= 0) {
        throw new UnrecoverableError('変換の元のファイルが空か、通常のファイルでない');
      }
      record = { size: info.size, startTime: 0 };
    } else if (ringSource !== null) {
      // 全録から外した局のリング：mirakcはもう知らない記録なので、recordsのAPIは使わず、リングを直接読む。
      // 全録の録画先のディスクが外れているあいだは、ファイルが見えないのを「消えた」と見なさず、あとでやり直す
      await requireStorageMarker(deps.storageGuard, 'ring', log);
      state.ringLocation = await locateRingSource(config.ringRoot, ringSource);
      if (!(ringSource.expectedSizeBytes > 0)) {
        throw new UnrecoverableError('全録から外した局のリングの記録の大きさが分からない');
      }
      record = { size: ringSource.expectedSizeBytes, startTime: 0 };
    } else if (timeshiftSource !== null) {
      // 残すのコピーがあり、ファイルが保存先にあれば、記録が残っていてもコピーから変換する
      // （コピーは記録と同じ中身で、解き直してあることもあるので、コピーを正とする）
      const copy = payload.archiveCopy;
      const copyFile = copy === undefined ? null : fileSourcePath(config.archiveRoot, copy);
      const copyInfo = copyFile === null ? null : await stat(copyFile).catch(() => null);
      if (copy !== undefined && copyInfo?.isFile() === true && copyInfo.size > 0) {
        state.sourceFile = copyFile;
        state.keyed = { ...payload, source: copy };
        log.info({ relPath: copy.relPath }, '残した番組の写しから変換する');
        record = { size: copyInfo.size, startTime: 0 };
      } else {
        // 全録の録画先のディスクが外れているあいだは、全録のmirakcがマーカーを待って記録を返せない。つながらないまま
        // 試行回数を使い切って失敗にしないよう、先にマーカーを確かめ、なければあとでやり直す
        await requireStorageMarker(deps.storageGuard, 'ring', log);
        let fetched;
        try {
          fetched = await client.getRecord(timeshiftSource.recorder, timeshiftSource.recordId);
        } catch (error) {
          if (error instanceof MirakcApiError && error.status === 404) {
            // コピーの行はあるのにファイルがない場合は、上書きの文と区別する
            throw new UnrecoverableError(copy === undefined ? CONVERT_RECORD_GONE : COPY_FILE_GONE);
          }
          // 全録のmirakcの作り直しの間などは、試行を使わず、あとでやり直す
          if (isMirakcUnreachable(error)) throw unreachableLater();
          throw error;
        }
        if (fetched.recording) throw new RetryLater('記録がまだ書かれている', MINUTE);
        record = { size: fetched.size, startTime: fetched.startTime };
        // 記録の頭が上書きで切り詰められている（mirakcは上書きの前線が記録に入ると、startを進めて頭を切る）
        state.cropped = payload.expectedSizeBytes > 0 && fetched.size < payload.expectedSizeBytes;
      }
    } else {
      throw new UnrecoverableError('変換の元がない（recorder・recordIdもsourceもない）');
    }
    if (payload.expectedSizeBytes > 0 && record.size !== payload.expectedSizeBytes) {
      log.warn(
        { expected: payload.expectedSizeBytes, actual: record.size },
        '記録の大きさが積んだときと違う。今の値を使う',
      );
    }
    // 前の試行がコピーを終えていて、同じ記録なら、コピーを省く（長い番組はコピーだけで数分かかる）。
    // コピーの外の途中の成果（変換後のファイルなど）は、どれも使わず消す
    const reuse = await canReuseSource(workDir, src, state.keyed, record.size);
    if (reuse) {
      await Promise.all([out, video, thumb].map((file) => rm(file, { force: true })));
      state.extracted = true;
      log.info({ sizeBytes: record.size }, '前の試行の取り出しが済んでいるので、取り出しを省く');
    } else {
      await rm(workDir, { recursive: true, force: true });
      await ensureDir(workDir);
    }
    // 直接読み（元をコピーせずtsreplaceへ流す）は、一括の変換で、前の試行が元の側の問題で失敗していないときだけ。コピー済みを使うときは、コピーがあるので使わない。
    // リングから読む（コピーや予約のDRのファイルではない）ときは、上書きまでの余裕も要る（足りなければ、速くコピーしてから変換する）
    const fromRing = state.sourceFile === null;
    // 上書きの見込みは、試行ごとに今のリングから見直す（積んだときの値は、ring_daysの固定か、測った保持の幅による）。
    // いちばん古い記録の録り始めと今から、今の保持の幅が分かる（この記録がいちばん古いときは使わない）。早いほうをとる
    let overwriteAtMs = payload.overwriteAtMs ?? null;
    if (timeshiftSource !== null && state.sourceFile === null) {
      const recorderInfo = await client
        .getTimeshiftRecorder(timeshiftSource.recorder)
        .catch(() => null);
      const live = liveOverwriteAtMs({
        recordStartMs: record.startTime,
        oldestStartMs: recorderInfo?.startTime ?? null,
        nowMs: now(),
      });
      if (live !== null)
        overwriteAtMs = overwriteAtMs === null ? live : Math.min(overwriteAtMs, live);
    }
    const direct =
      config.directRead === true &&
      mode === 'batch' &&
      encoder.id !== 'software' &&
      !directAbandoned &&
      !lastResort &&
      !state.cropped &&
      !reuse &&
      (!fromRing || hasDirectMargin(overwriteAtMs, payload.expectedDurationMs, now()));
    if (!direct && config.directRead === true && !reuse && (mode === 'batch' || lastResort)) {
      state.directSkipped = directAbandoned
        ? `前の試行で直接読みの元の側の問題があった（${payload.directDisabled ?? ''}）`
        : lastResort
          ? '変換の道具の失敗が続いたので、最後は写してから2段階で変換する'
          : encoder.id === 'software'
            ? 'ソフトウェアのエンコーダー（読みが遅く、上書きに追いつかれやすい）'
            : state.cropped
              ? '記録の頭が上書きで切り詰められている'
              : '上書きまでの余裕が足りない';
    }
    // CMの位置を調べる録画データを残す見込みなら、流しながら同じバイトをsrc.tsへ書く（コピーしながら変換）。
    // 残せない見込み（本数・空き）なら書かない
    const copy =
      direct &&
      payload.keepSourceForCm !== undefined &&
      deps.cmSources !== undefined &&
      cmKey !== null &&
      payload.recordingId !== undefined &&
      (await wouldKeepCmSource(deps.cmSources, {
        recordingId: payload.recordingId,
        sizeBytes: record.size,
        minFreePercent: payload.keepSourceForCm.minFreePercent,
        workSpaceFactor: WORK_SPACE_FACTOR,
        // 出来上がり（out.ts）の分も、コピーを書いているあいだ作業領域にある
        reserveBytes: record.size,
      }).catch(() => false));
    // コピーを省くときは、元のファイルがもう置かれている分だけ少なくてよい。直接読みは出来上がりの分だけ
    // （コピーも書くときは、コピーする形と同じ倍率）
    await ensureFree(
      ctx,
      Math.ceil(
        record.size *
          (direct && !copy ? DIRECT_WORK_SPACE_FACTOR : WORK_SPACE_FACTOR - (reuse ? 1 : 0)),
      ),
    );
    return { ...record, reuse, direct, copy };
  });
}

/**
 * 全録の記録が、読んでいるあいだに上書きされていないか。mirakcは上書きの前線が記録に入ると、記録の開始時刻を進めて
 * 頭を切り詰める。読み出しは開いた時点の位置と大きさで固定して読むので、途中で上書きされても大きさは合う。
 * 取り直した記録の開始時刻と大きさが、始めと同じか確かめる。違えば理由、同じならnull。
 * 確かめられない（mirakcにつながらない）ときは、試行を使わずあとでやり直す
 *
 * @param ctx この試行の段階が共有する値
 * @param record 読み始めたときの記録の情報
 * @returns 上書きで変わっていれば理由、同じならnull
 * @throws {@link RetryLater} mirakcにつながらないとき
 */
async function recheckSource(ctx: ConvertContext, record: SourceInfo): Promise<string | null> {
  const { timeshiftSource, ringSource, client, state } = ctx;
  if (ringSource !== null && state.ringLocation !== null) {
    // 全録から外した局のリング：記録の場所（data-fileの開始位置）が変わっていないか
    const again = await locateRecord({
      tsFile: state.ringLocation.tsFile,
      dataFile: ringSource.dataFile,
      recordId: ringSource.recordId,
    });
    return again?.startPos === state.ringLocation.startPos
      ? null
      : '読んでいるあいだにリングの記録の場所が変わった';
  }
  if (timeshiftSource === null || state.sourceFile !== null) return null;
  let fetched;
  try {
    fetched = await client.getRecord(timeshiftSource.recorder, timeshiftSource.recordId);
  } catch (error) {
    if (error instanceof MirakcApiError && error.status === 404)
      return '記録が消えていた（上書き）';
    if (isMirakcUnreachable(error)) throw unreachableLater();
    throw error;
  }
  if (fetched.startTime === record.startTime && fetched.size === record.size) return null;
  return `読んでいるあいだに記録が上書きで変わった（開始 ${record.startTime} → ${fetched.startTime}、大きさ ${record.size} → ${fetched.size}）`;
}

/**
 * 直接読みの準備：流れの頭だけ先に読み、映像の情報を決められれば、元をコピーせずにtsreplaceへ流す。
 * 決められなければ（映像が見つからない、頭が暗号のまま、読めない）、その理由を残して、コピーする形にする
 *
 * @param ctx この試行の段階が共有する値
 * @param size 元の大きさ（バイト）
 * @param copy 流しながらsrc.tsも書くか
 * @returns 直接読みの準備。直接読みにしなければnull
 */
async function openDirect(
  ctx: ConvertContext,
  size: number,
  copy: boolean,
): Promise<DirectPlan | null> {
  const {
    deps,
    payload,
    job,
    config,
    toolchain,
    timeshiftSource,
    ringSource,
    log,
    now,
    logFile,
    workDir,
    src,
    client,
    state,
  } = ctx;
  let stream: Readable | null = null;
  const giveUp = (reason: string): null => {
    stream?.destroy();
    state.directSkipped = reason;
    log.info({ reason }, '直接読みにしない。写してから変換する');
    return null;
  };
  try {
    if (ringSource !== null) {
      if (state.ringLocation === null) throw new UnrecoverableError('変換の元がない');
      stream = streamRing(state.ringLocation, 0, size);
    } else if (state.sourceFile !== null) {
      stream = createReadStream(state.sourceFile, { highWaterMark: 4 * 1024 * 1024 });
    } else if (timeshiftSource !== null) {
      stream = await openStream(
        client.recordStreamUrl(timeshiftSource.recorder, timeshiftSource.recordId),
        deps.signal,
      );
    } else {
      throw new UnrecoverableError('変換の元がない');
    }
    const { head, iterator } = await readHead(stream, config.directHeadBytes ?? DIRECT_HEAD_BYTES);
    const inspection = inspectBuffer(head);
    if (
      isUndecodedSource({
        undecoded: inspection.undecodedPusi,
        media: inspection.mediaPusi,
        durationSec: null,
      })
    ) {
      return giveUp('流れの頭が暗号のまま');
    }
    if (inspection.resolutionChanges.length > 0) {
      return giveUp('流れの頭に、映像の解像度が変わる位置がある（分けて変換する）');
    }
    const headPath = join(workDir, 'head.ts');
    await writeFile(headPath, head);
    const headProbe = await ffprobe(toolchain.ffprobe, headPath, { logFile });
    if (inspection.videoPid === null || headProbe.video === null) {
      return giveUp('流れの頭に映像が見つからない');
    }
    const startedAt = now();
    let lastProgressAt = startedAt;
    const onBytes = (bytes: number) => {
      const at = now();
      if (at - lastProgressAt < PROGRESS_INTERVAL_MS || size <= 0) return;
      lastProgressAt = at;
      const rate = bytes / Math.max(1, at - startedAt);
      void job
        .updateProgress({
          stage: 'encoding',
          percent: Math.min(99, Math.round((bytes / size) * 1000) / 10),
          ...(rate > 0 ? { etaSec: Math.round((size - bytes) / rate / 1000) } : {}),
        })
        .catch(() => undefined);
    };
    // tsreplaceが読むFIFO。作業領域のファイルシステムが作れないことがあるので、一時ディレクトリに作る。作れなければコピーする形にする
    const fifo = join(tmpdir(), `mirune-${payload.mediaId}-${process.pid}.fifo`);
    try {
      await makeFifo(fifo);
    } catch (error) {
      log.warn({ err: error }, 'FIFOを作れなかった');
      return giveUp('FIFOを作れない');
    }
    const copyStream = copy ? createWriteStream(src) : null;
    return {
      pump: new DirectPump(head, iterator, stream, onBytes, copyStream),
      headProbe,
      fifo,
    };
  } catch (error) {
    stream?.destroy();
    deps.signal?.throwIfAborted();
    if (error instanceof UnrecoverableError) throw error;
    if (isMirakcUnreachable(error)) throw unreachableLater();
    log.warn({ err: error }, '直接読みの準備に失敗した');
    return giveUp(
      `準備に失敗（${error instanceof Error ? error.message.split('\n')[0] : '不明'}）`,
    );
  }
}

/**
 * 2切り出し：元を作業領域へコピーする。直接読みにするときは、流し込みの準備だけをする（state.directPlan）
 *
 * @param ctx この試行の段階が共有する値
 * @param record 準備の段で確かめた元
 * @returns コピーが済んだときに解決する
 */
export async function extractSource(ctx: ConvertContext, record: PreparedSource): Promise<void> {
  const { deps, job, timeshiftSource, ringSource, now, stage, workDir, src, client, state } = ctx;
  return stage('extract', async () => {
    if (record.reuse) return;
    if (record.direct) {
      state.directPlan = await openDirect(ctx, record.size, record.copy);
      if (state.directPlan !== null) return;
      // コピーする形に切り替える。コピーする分の空きを確かめ直す
      await ensureFree(ctx, Math.ceil(record.size * WORK_SPACE_FACTOR));
    }
    if (ringSource !== null) {
      // 全録から外した局のリングからの変換：記録の頭から大きさの分を、作業領域にコピーする（切り出しの代わり）
      if (state.ringLocation === null) throw new UnrecoverableError('変換の元がない');
      const startedAt = now();
      let lastProgressAt = startedAt;
      let bytes = 0;
      const tally = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          const at = now();
          if (at - lastProgressAt >= PROGRESS_INTERVAL_MS && record.size > 0) {
            lastProgressAt = at;
            const rate = bytes / Math.max(1, at - startedAt);
            void job
              .updateProgress({
                stage: 'extracting',
                percent: Math.min(99, Math.round((bytes / record.size) * 1000) / 10),
                ...(rate > 0 ? { etaSec: Math.round((record.size - bytes) / rate / 1000) } : {}),
              })
              .catch(() => undefined);
          }
          callback(null, chunk);
        },
      });
      await pipeline(
        streamRing(state.ringLocation, 0, record.size),
        tally,
        createWriteStream(src),
        ...(deps.signal === undefined ? [] : [{ signal: deps.signal }]),
      );
      const copied = (await stat(src)).size;
      if (copied !== record.size) {
        throw new Error(`リングから写した大きさが合わない（${copied} / ${record.size}）`);
      }
      const marker: ExtractedMarker = { source: sourceKeyOf(state.keyed), size: record.size };
      await writeFile(join(workDir, EXTRACTED_MARKER), JSON.stringify(marker));
      state.extracted = true;
      return;
    }
    if (state.sourceFile !== null) {
      // ファイルからの変換：archiveのファイルを作業領域にコピーする（切り出しの代わり。NFS越しでも同じ）。
      // 大きさを照合し、最後までコピーできたマーカーを置く（全録の記録と同じ）
      await copyFile(state.sourceFile, src);
      const copied = (await stat(src)).size;
      if (copied !== record.size) {
        throw new Error(`写した大きさが合わない（${copied} / ${record.size}）`);
      }
      const marker: ExtractedMarker = { source: sourceKeyOf(state.keyed), size: record.size };
      await writeFile(join(workDir, EXTRACTED_MARKER), JSON.stringify(marker));
      state.extracted = true;
      return;
    }
    if (timeshiftSource === null) throw new UnrecoverableError('変換の元がない');
    const url = client.recordStreamUrl(timeshiftSource.recorder, timeshiftSource.recordId);
    // 長い番組はコピーに数分かかるので、記録の大きさに対する割合を変換と同じ間隔で記録する
    const startedAt = now();
    let lastProgressAt = startedAt;
    const onBytes = (bytes: number) => {
      const at = now();
      if (at - lastProgressAt < PROGRESS_INTERVAL_MS || record.size <= 0) return;
      lastProgressAt = at;
      const rate = bytes / Math.max(1, at - startedAt);
      void job
        .updateProgress({
          stage: 'extracting',
          percent: Math.min(99, Math.round((bytes / record.size) * 1000) / 10),
          ...(rate > 0 ? { etaSec: Math.round((record.size - bytes) / rate / 1000) } : {}),
        })
        .catch(() => undefined);
    };
    try {
      await downloadToFile(url, src, deps.signal, onBytes);
    } catch (error) {
      if (isMirakcUnreachable(error)) throw unreachableLater();
      if (!(error instanceof HttpStatusError)) throw error;
      throw new Error(
        error.status === 204
          ? '記録がまだ空（HTTP 204）'
          : `記録を切り出せない（HTTP ${error.status}）`,
      );
    }
    const size = (await stat(src)).size;
    if (size !== record.size)
      throw new Error(`切り出した大きさが合わない（${size} / ${record.size}）`);
    // コピーし終えたら記録を取り直し、読んでいるあいだに上書きされていないか確かめる
    const changed = await recheckSource(ctx, record);
    if (changed !== null) throw new Error(changed);
    // 最後までコピーできたマーカー。再試行（workerの再起動を含む）が、このコピーを省けるようにする
    const marker: ExtractedMarker = { source: sourceKeyOf(state.keyed), size: record.size };
    await writeFile(join(workDir, EXTRACTED_MARKER), JSON.stringify(marker));
    state.extracted = true;
  });
}

/**
 * 3元の検査（ffprobeと、TSの検査）
 *
 * @param ctx この試行の段階が共有する値
 * @returns ffprobeとTSの検査の結果
 * @throws {@link UnrecoverableError} 元の映像が見つからないとき
 */
async function inspectSource(ctx: ConvertContext): Promise<SourceCheck> {
  const { toolchain, log, logFile, src } = ctx;
  const [probe, inspection] = await Promise.all([
    ffprobe(toolchain.ffprobe, src, { logFile }),
    inspectFile(src),
  ]);
  if (inspection.videoPid === null || probe.video === null) {
    throw new UnrecoverableError('元の映像が見つからない（PAT・PMTが壊れた録画）');
  }
  log.info(
    {
      tei: inspection.tei,
      ccErrors: inspection.ccErrors,
      undecoded: inspection.undecodedPusi,
      durationSec: probe.durationSec,
    },
    '元の検査',
  );
  return { probe, inspection };
}

/**
 * 記録の全体を読んで数える（inspectFile）。先頭は解けていて途中から暗号のままの録画も、ここで分かる
 *
 * @param s 元の検査の結果
 * @returns 暗号のまま残った部分が基準を超えていればtrue
 */
function undecoded(s: SourceCheck): boolean {
  return isUndecodedSource({
    undecoded: s.inspection.undecodedPusi,
    media: s.inspection.mediaPusi,
    durationSec: s.probe.durationSec,
  });
}

/**
 * コピーする形の元の検査（暗号のままなら、全録のカードで解き直す）。直接読みでは、変換のあとに同じ検査をする
 *
 * @param ctx この試行の段階が共有する値
 * @param record 準備の段で確かめた元
 * @returns コピーした元の検査の結果（解き直したあとのものを含む）
 * @throws {@link UnrecoverableError} 暗号のままで解き直せないとき
 */
export async function prepareClassicSource(
  ctx: ConvertContext,
  record: PreparedSource,
): Promise<SourceCheck> {
  const { deps, job, log, now, stage, workDir, src, state } = ctx;
  // 切り出しが終わった。つづく元の検査は長い番組だと数分かかるので、画面が止まって見えないよう、
  // コピーが済んだこと（extractingのまま100）を1回知らせる（段階は増やさない。画面は「録画データを確かめています」と出す）
  deps.signal?.throwIfAborted();
  await job.updateProgress({ stage: 'extracting', percent: 100 });

  let source = await stage('inspect-source', () => inspectSource(ctx));
  deps.signal?.throwIfAborted();

  // 3a 暗号のまま録られていたら、全録のカードで解き直してから検査し直す
  // （docs/design/paid-channels-remote-card.md §6）。解き直しを頼めないマシン（追加の変換マシン）は、失敗にする
  if (undecoded(source) && deps.redecode !== undefined) {
    const redecode = deps.redecode;
    const redecoded = await stage('redecode', async () => {
      const decoded = join(workDir, 'src.decoded.ts');
      let lastProgressAt = 0;
      const report = (bytes: number) => {
        const at = now();
        if (at - lastProgressAt < PROGRESS_INTERVAL_MS) return;
        lastProgressAt = at;
        void job
          .updateProgress({
            stage: 'extracting',
            redecoding: true,
            percent: Math.min(99, Math.round((bytes / record.size) * 1000) / 10),
          })
          .catch(() => undefined);
      };
      report(0);
      let done: boolean;
      try {
        done = await redecode({ src, dest: decoded, signal: deps.signal, onBytes: report });
      } catch (error) {
        deps.signal?.throwIfAborted();
        // 途中で切れた（カードの読み直しで復号器が止まった、など）。再試行で、コピーした元からもう一度解き直す
        log.warn({ err: error }, '暗号の解き直しが途中で終わった');
        throw new Error(`${UNDECODED_SOURCE_REASON}（解き直しが途中で終わった）`);
      }
      if (!done) {
        await rm(decoded, { force: true });
        log.warn('暗号の解き直しを頼めなかった');
        return false;
      }
      const size = (await stat(decoded)).size;
      if (size !== record.size) {
        await rm(decoded, { force: true });
        // カードを使えないと、復号器は何も出さずに終わる
        throw new Error(
          `${UNDECODED_SOURCE_REASON}（解き直した大きさが合わない：${size} / ${record.size}）`,
        );
      }
      // 大きさは同じなので、コピーのマーカーはそのまま使える（再試行は、解き直したものから始まる）
      await rename(decoded, src);
      return true;
    });
    if (redecoded) {
      deps.signal?.throwIfAborted();
      await job.updateProgress({ stage: 'extracting', percent: 100 });
      source = await stage('inspect-redecoded', () => inspectSource(ctx));
      // 解けたと認めるのは、全体を数えて、暗号のままの先頭が録り始めの鍵待ちの程度（100個未満）まで減ったときのみ。
      // 一部だけ解けた（割合は半分を下回ったが、暗号がまとまって残る）ものは、変換の可否は元の検査の判定に任せ、
      // 保存先のDRは置き換えない
      const clean =
        !undecoded(source) && source.inspection.undecodedPusi < UNDECODED_MIN_MEDIA_PUSI;
      log.info({ undecoded: source.inspection.undecodedPusi, clean }, '暗号を解き直した結果');
      if (clean) {
        // 元が保存先のファイル（残した番組のコピー、予約で録ったDR）なら、DRの再生でも解けているように置き換える。
        // 置き換えられなくても、変換は解き直したものから続ける
        if (state.sourceFile !== null) {
          const file = state.sourceFile;
          await stage('replace-source', async () => {
            try {
              await requireStorageMarker(deps.storageGuard, 'archive', log);
              await replaceWithRedecoded(src, file, record.size);
              log.info({ file }, '保存先のDRを、解き直したものに置き換えた（元は残した）');
            } catch (error) {
              log.warn({ err: error, file }, '保存先のDRを、解き直したものに置き換えられなかった');
            }
          });
        }
      }
    }
  }
  // 暗号を解けていない録画（復号に失敗したまま録られ、解き直せもしない）は、何度変換しても同じなので、encodeに進まず
  // 失敗にする。再試行しない（UnrecoverableError）。coordinatorが専用の通知を出し、カードリーダーを読み直させる
  if (undecoded(source)) {
    throw new UnrecoverableError(
      `${UNDECODED_SOURCE_REASON}（映像と音声の先頭${source.inspection.mediaPusi}個のうち${source.inspection.undecodedPusi}個が暗号のまま）`,
    );
  }
  deps.signal?.throwIfAborted();

  return source;
}

/**
 * 1つのファイルを変換する（一括または2段階）。分けて変換するときは部分ごとに呼ぶ
 *
 * @param ctx この試行の段階が共有する値
 * @param env エンコーダーの指定と進み具合の受け口
 * @param input 変換するTS
 * @param output 出来上がりのTS
 * @param videoOutput 2段階のときの、映像だけの中間ファイル
 */
async function convertFile(
  ctx: ConvertContext,
  env: EncodeEnv,
  input: string,
  output: string,
  videoOutput: string,
): Promise<void> {
  const { toolchain, encoder, logFile, mode } = ctx;
  const { onStderrLine, signalOption } = env;
  if (mode === 'batch') {
    const inv = batchInvocation(toolchain.tsreplace, encoder, env.context, input, output);
    await runChecked({
      ...inv,
      logFile,
      idleTimeoutMs: CONVERT_IDLE_TIMEOUT_MS,
      onStderrLine,
      ...signalOption,
    });
  } else {
    const inv = twoStageInvocations(
      toolchain.tsreplace,
      encoder,
      env.context,
      input,
      videoOutput,
      output,
    );
    await runChecked({
      ...inv.encode,
      logFile,
      idleTimeoutMs: CONVERT_IDLE_TIMEOUT_MS,
      onStderrLine,
      ...signalOption,
    });
    await runChecked({
      ...inv.replace,
      logFile,
      idleTimeoutMs: CONVERT_IDLE_TIMEOUT_MS,
      ...signalOption,
    });
  }
}

/**
 * 映像の解像度が途中で変わる録画（コピーした元の検査で見つけた）：切り替えの位置で分け、部分ごとに変換して、
 * 出来上がりをout.tsへ順に足す（docs/design/convert-direct.md §7）。キーフレームのない部分は、tsreplaceが異常終了するので
 * 変換に渡さず、捨てる（映像も音声も。長さは数分の1秒で、検証の許し幅1秒に収まる）
 *
 * @param ctx この試行の段階が共有する値
 * @param env エンコーダーの指定と進み具合の受け口
 * @param record 準備の段で確かめた元
 * @param encodeProbe 変換に渡す映像の情報
 * @param inspection コピーした元のTSの検査の結果
 * @returns 分けて変換したときtrue
 */
async function convertSplit(
  ctx: ConvertContext,
  env: EncodeEnv,
  record: PreparedSource,
  encodeProbe: ProbeResult,
  inspection: TsInspection,
): Promise<boolean> {
  const { deps, payload, toolchain, log, logFile, workDir, src, out, state } = ctx;
  const { part } = env;
  const segments = planSegments(inspection, record.size);
  if (segments === null) return false;
  const kept = [];
  for (const seg of segments) {
    if (await hasKeyframe(src, seg.start, seg.end, seg.pid)) kept.push(seg);
  }
  const dropped = segments.length - kept.length;
  if (kept.length === 0) {
    throw new Error('解像度の変わる位置で分けたが、どの部分にもキーフレームがない');
  }
  log.info(
    { parts: kept.length, dropped, changes: inspection.resolutionChanges },
    '映像の解像度が途中で変わる録画。切り替えの位置で分け、部分ごとに元の解像度のまま変換する',
  );
  // 部分の元と、出来上がりのつなぎ先が、元のほかに要る。足りなければ待つ
  await ensureFree(ctx, Math.ceil(record.size * 1.2));
  const totalBytes = kept.reduce((sum, seg) => sum + (seg.end - seg.start), 0);
  const durationSec = encodeProbe.durationSec ?? payload.expectedDurationMs / 1000;
  let doneBytes = 0;
  let elapsedSec = 0;
  let sections: MediaSection[] | null = [];
  await rm(out, { force: true });
  for (const [i, seg] of kept.entries()) {
    deps.signal?.throwIfAborted();
    const input = join(workDir, `seg-${i}.ts`);
    const output = join(workDir, `seg-${i}-out.ts`);
    const videoOutput = join(workDir, `seg-${i}-video.ts`);
    const partBytes = seg.end - seg.start;
    part.progress = { doneBytes, partBytes, totalBytes };
    part.frames = expectedOutputFrames({
      durationSec: (durationSec * partBytes) / totalBytes,
      sourceFps: encodeProbe.video?.fps ?? null,
      deinterlace: payload.profileSnapshot.deinterlace,
    });
    try {
      await copyRange(src, seg.start, seg.end, input, deps.signal);
      await convertFile(ctx, env, input, output, videoOutput);
      // 区間の長さ（再生側が、途中からの位置を区間に直すのに使う）。読めなければ、区間の一覧は残さない
      const partProbe = await ffprobe(toolchain.ffprobe, output, { logFile }).catch(() => null);
      const startByte = await stat(out).then(
        (info) => info.size,
        () => 0,
      );
      await appendFileTo(out, output, deps.signal);
      // PMTの差し替えで次の区間にないPIDを閉じる（遅れて出る最後のPESのデコードエラーを防ぐ）。続くPIDには足さない
      if (i < kept.length - 1 && seg.closePids.length > 0) {
        await appendFile(out, Buffer.concat(seg.closePids.map((pid) => closingPacket(pid))));
      }
      const endByte = (await stat(out)).size;
      const length = partProbe?.durationSec ?? null;
      if (length === null || !(length > 0) || sections === null) sections = null;
      else {
        sections.push({
          startByte,
          endByte,
          startSec: elapsedSec,
          durationSec: length,
          width: seg.width,
          height: seg.height,
          dar: seg.dar,
        });
        elapsedSec += length;
      }
    } finally {
      await Promise.all([input, output, videoOutput].map((f) => rm(f, { force: true })));
    }
    doneBytes += partBytes;
  }
  part.progress = null;
  state.splitInfo = {
    parts: kept.length,
    dropped,
    formats: kept.map((k) => `${k.width}x${k.height}(${k.dar})`),
    sections: sections !== null && sections.length >= 2 ? sections : null,
  };
  return true;
}

/**
 * 直接読みの変換：元をFIFOへ流し込みながらtsreplaceで変換し、流し込みの結果で元の側の問題かを判定する
 *
 * @param ctx この試行の段階が共有する値
 * @param env エンコーダーの指定と進み具合の受け口
 * @param directPlan 直接読みの準備ができた元
 * @throws {@link DirectSourceError} 元の側の問題で失敗したとき
 */
async function encodeDirect(
  ctx: ConvertContext,
  env: EncodeEnv,
  directPlan: DirectPlan,
): Promise<void> {
  const { deps, toolchain, encoder, logFile, out } = ctx;
  const { context, onStderrLine, signalOption } = env;
  // 元をFIFO（名前付きパイプ）へ流し込む（標準入力だと映像のPIDが変わる。docs/design/convert-direct.md §3.2）。
  // 流し込みが途中で切れたら（元が切れた、中断）、tsreplaceが成功しても失敗にする
  const fifo = directPlan.fifo;
  const inv = batchInvocation(toolchain.tsreplace, encoder, context, fifo, out);
  let pumpError: unknown = null;
  const state = { settled: false };
  // tsreplaceがFIFOを開く前にNodeが書き始めても、openが待つだけで詰まらない
  // tsreplaceが終わったら、こちらの中断で流し込みを止め、元を破棄する（元の読みで待ったままにしない）
  const pumpAbort = new AbortController();
  const pumpSignal =
    deps.signal === undefined ? pumpAbort.signal : AbortSignal.any([deps.signal, pumpAbort.signal]);
  const pumped = directPlan.pump
    .run(createWriteStream(fifo), pumpSignal)
    .catch((error: unknown) => {
      pumpError = error;
    })
    .finally(() => {
      state.settled = true;
    });
  let runError: unknown = null;
  try {
    await runChecked({
      ...inv,
      logFile,
      idleTimeoutMs: CONVERT_IDLE_TIMEOUT_MS,
      onStderrLine,
      ...signalOption,
    });
  } catch (error) {
    runError = error;
  } finally {
    // tsreplaceが終わった（落ちた）のに、書き手がFIFOを開けずに待っていたら、先へ進めて抜けさせる
    // 変換のツールが終わったので、元の読みも打ち切る（元の読みで待っている書き手を抜けさせる）
    pumpAbort.abort();
    directPlan.pump.abort();
    while (!state.settled) {
      await releaseFifoWriter(fifo);
      await Promise.race([pumped, new Promise((resolve) => setTimeout(resolve, 50))]);
    }
    await rm(fifo, { force: true });
  }
  // 流しながら暗号のままと分かって止めた：元の側の問題（次はコピーして解き直す）
  if (directPlan.pump.undecodedStop) {
    throw new DirectSourceError('流しているあいだに、元が暗号のままと分かった');
  }
  // 流しながら、映像の解像度が途中で変わると分かって止めた：次はコピーしてから、切り替えの位置で分けて変換する
  if (directPlan.pump.resolutionStop) {
    throw new DirectSourceError(
      '映像の解像度が途中で変わる録画（次は写して、切り替えの位置で分けて変換する）',
    );
  }
  // 元を読む側の失敗は、元の側の問題（次はコピーする形）。tsreplaceが先に落ちた失敗は、変換のツールの問題（直接読みのまま）
  if (directPlan.pump.sourceError !== null) {
    deps.signal?.throwIfAborted();
    // その時点でmirakcにつながらなければ、元の側の問題とせず、試行を使わずあとでやり直す
    if (isMirakcUnreachable(directPlan.pump.sourceError)) throw unreachableLater();
    throw new DirectSourceError('元を読めなかった（途中で切れた）', directPlan.pump.sourceError);
  }
  // 変換のツールが落ちたときも、そこまでの流し込みの検査を見てから判定する（元の側の問題なら、次はコピーする形）
  if (runError !== null) {
    const seen = directPlan.pump.inspector.finish();
    if (
      isUndecodedSource({
        undecoded: seen.undecodedPusi,
        media: seen.mediaPusi,
        durationSec: null,
      })
    ) {
      throw new DirectSourceError('変換の道具が落ちた。そこまでの元が暗号のままだった', runError);
    }
    if (pumpError !== null && !isConsequenceOfToolExit(pumpError)) {
      throw new DirectSourceError('変換の道具が落ちた。元の流し込みも失敗していた', pumpError);
    }
    throw runError instanceof Error
      ? runError
      : new Error('変換の道具が失敗した', { cause: runError });
  }
  if (pumpError !== null) {
    deps.signal?.throwIfAborted();
    throw new DirectSourceError('元を流し込めなかった（途中で切れた）', pumpError);
  }
}

/**
 * 4変換。変換に渡す映像の情報は、コピーした元の検査、または直接読みでは流れの頭の検査から得る
 *
 * @param ctx この試行の段階が共有する値
 * @param record 準備の段で確かめた元
 * @param classicSource コピーした元の検査の結果。直接読みならnull
 * @param directPlan 直接読みの準備ができた元。直接読みでなければnull
 * @param encodeProbe 変換に渡す映像の情報
 * @returns 変換が済んだときに解決する
 */
export async function encodeSource(
  ctx: ConvertContext,
  record: PreparedSource,
  classicSource: SourceCheck | null,
  directPlan: DirectPlan | null,
  encodeProbe: ProbeResult,
): Promise<void> {
  const {
    deps,
    payload,
    job,
    useFallback,
    encoder,
    log,
    now,
    stage,
    logFile,
    src,
    out,
    video,
    mode,
    readBySoftware,
    decoder,
    decoderUsed,
    state,
  } = ctx;
  return stage('encode', async () => {
    const context = {
      profile: payload.profileSnapshot,
      quality: payload.quality,
      decoder,
      inputFrameRate: encodeProbe.video?.frameRate ?? null,
    };
    let lastProgressAt = 0;
    // 分けて変換しているとき、いまの部分の位置づけ（進み具合を全体の割合に直す）と、その部分の見込みのフレーム数
    const part: { progress: PartProgress | null; frames: number | null } = {
      progress: null,
      frames: null,
    };
    // 一括の方式は長さが分からず割合が付かないので、フレーム数を見込みの総数で割る
    // （直接読みでは流したバイト数から割合を出すので、この見込みは使わない）
    const expectedFrames = expectedOutputFrames({
      durationSec: encodeProbe.durationSec ?? payload.expectedDurationMs / 1000,
      sourceFps: encodeProbe.video?.fps ?? null,
      deinterlace: payload.profileSnapshot.deinterlace,
    });
    const onStderrLine = (line: string) => {
      if (directPlan !== null || now() - lastProgressAt < PROGRESS_INTERVAL_MS) return;
      const parsed = parseEncoderProgress(line);
      const own =
        parsed === null
          ? null
          : estimateProgress(parsed, part.progress === null ? expectedFrames : part.frames);
      if (own === null) return;
      const estimate = part.progress === null ? own : splitProgress(own, part.progress);
      lastProgressAt = now();
      void job
        .updateProgress({
          stage: 'encoding',
          percent: Math.round(estimate.percent * 10) / 10,
          ...(estimate.etaSec === null ? {} : { etaSec: estimate.etaSec }),
        })
        .catch(() => undefined);
    };
    const signalOption = deps.signal === undefined ? {} : { signal: deps.signal };
    log.info({ mode, encoder: encoder.id, decoder: decoderUsed }, '変換の方式');
    if (useFallback) {
      log.warn(
        { hardware: deps.encoder.id, attempt: job.attemptsMade + 1 },
        'ハードウェアでの変換が続けて失敗したので、この番組はソフトウェアで変換する',
      );
    }
    if (encoder.id !== 'nvenc' && payload.profileSnapshot.extraArgs.length > 0) {
      log.warn(
        { count: payload.profileSnapshot.extraArgs.length, encoder: encoder.id },
        '追加の指定はNVEncC用なので、このエンコーダーには渡さない',
      );
    }
    if (readBySoftware) {
      log.warn('前の変換が元の映像の読み取りで止まったので、CPU（avsw）で読む');
      await ensureDir(dirname(logFile));
      await appendFile(
        logFile,
        '# 前の変換が元の映像の読み取りで止まったため、CPU（--avsw）で読む\n',
      );
    }
    const env: EncodeEnv = { context, onStderrLine, signalOption, part };
    try {
      if (directPlan !== null) {
        await encodeDirect(ctx, env, directPlan);
      } else if (
        classicSource === null ||
        !(await convertSplit(ctx, env, record, encodeProbe, classicSource.inspection))
      ) {
        await convertFile(ctx, env, src, out, video);
      }
    } catch (error) {
      // GPUを見失った（デバイスを開けない）失敗は、元の録画のせいではなく、再試行の回数も使わない。
      // workerの立て直しを頼み、変換は待ちに戻す（立て直した後に、同じ録画をもう一度変換する）
      const detail = gpuLostDetail(error);
      if (detail !== null && deps.signal?.aborted !== true) {
        log.warn({ detail }, 'GPUを見失って変換が止まった。待ちに戻す');
        state.gpuLost = true;
        deps.onGpuLost?.(detail);
        throw new RetryLater(`GPUを見失った（${detail}）`, GPU_LOST_RETRY_MS);
      }
      throw error;
    }
    const profile = payload.profileSnapshot;
    if (profile.fpsMode !== 'cfr60') {
      log.warn(
        { fpsMode: profile.fpsMode },
        'このフレームレートの扱いは未検証。59.94fps（cfr60）で変換した',
      );
    }
  });
}

/**
 * 直接読みの元の検査：流しながら数えた結果で、コピーする形の検査と同じ判定をする。合格しなければ、変換の結果は捨てて
 * 失敗にする（次の試行は、コピーしてから検査し、必要なら解き直してから変換する形になる）
 *
 * @param ctx この試行の段階が共有する値
 * @param record 準備の段で確かめた元
 * @param directPlan 直接読みの準備ができた元
 * @returns 流しながら数えた結果で作った元の検査の結果
 * @throws {@link DirectSourceError} 流し込みの結果が合わない、または暗号のままの部分があったとき
 */
export async function inspectDirectSource(
  ctx: ConvertContext,
  record: PreparedSource,
  directPlan: DirectPlan | null,
): Promise<SourceCheck> {
  const { toolchain, log, stage, logFile, workDir, src, state } = ctx;
  return stage('inspect-source', async () => {
    if (directPlan === null) throw new Error('元の検査がない');
    const { pump, headProbe } = directPlan;
    if (pump.bytes !== record.size) {
      throw new DirectSourceError(`流し込んだ大きさが合わない（${pump.bytes} / ${record.size}）`);
    }
    const changed = await recheckSource(ctx, record);
    if (changed !== null) throw new DirectSourceError(changed);
    // コピーは、最後まで書けて、大きさが元と合うときだけ残す。変換の結果の可否とは別に決める
    state.directCopied =
      pump.copyComplete &&
      (await stat(src).then(
        (info) => info.size === record.size,
        () => false,
      ));
    if (state.directCopied) {
      // 完成したコピーは、コピーが済んだマーカーを置き、GPUの見失い・停止・コピーする形への切り替えのあとで使い回す
      const marker: ExtractedMarker = { source: sourceKeyOf(state.keyed), size: record.size };
      await writeFile(join(workDir, EXTRACTED_MARKER), JSON.stringify(marker));
      state.extracted = true;
    } else {
      await rm(src, { force: true });
    }
    const inspection = pump.inspector.finish();
    if (inspection.videoPid === null) throw new DirectSourceError('元の映像が見つからない');
    // 再生時間は、頭と末尾の控えをffprobeに読ませ、頭の開始時刻と末尾の終了時刻から求める
    const tailPath = join(workDir, 'tail.ts');
    await writeFile(tailPath, pump.tailBuffer());
    const tail = await ffprobe(toolchain.ffprobe, tailPath, { logFile });
    const durationSec = durationFromEnds(
      headProbe.startTimeSec,
      tail.startTimeSec,
      tail.durationSec,
    );
    if (durationSec === null) throw new DirectSourceError('元の再生時間を読めなかった');
    const checked = { probe: { ...headProbe, durationSec }, inspection };
    log.info(
      {
        tei: inspection.tei,
        ccErrors: inspection.ccErrors,
        undecoded: inspection.undecodedPusi,
        durationSec,
      },
      '元の検査（直接読み）',
    );
    if (undecoded(checked)) {
      throw new DirectSourceError(
        `流し込みで変換した元に暗号のままの部分があった（映像と音声の先頭${inspection.mediaPusi}個のうち${inspection.undecodedPusi}個）。次は写してから変換する`,
      );
    }
    return checked;
  });
}

/**
 * 5検証
 *
 * @param ctx この試行の段階が共有する値
 * @param source 元の検査の結果
 * @param directPlan 直接読みの準備ができた元。直接読みでなければnull
 * @returns 検証の結果と、出来上がりのffprobe・TSの検査
 * @throws {@link DirectSourceError} 直接読みで、出来上がりの映像のPIDが元と違うとき
 */
export async function verifyOutput(
  ctx: ConvertContext,
  source: SourceCheck,
  directPlan: DirectPlan | null,
): Promise<Verification> {
  const { payload, config, toolchain, stage, logFile, out } = ctx;
  return stage('verify', async () => {
    const [probe, inspection] = await Promise.all([
      ffprobe(toolchain.ffprobe, out, { logFile }),
      inspectFile(out),
    ]);
    const decodeErrors = config.fullDecodeCheck
      ? await countVideoDecodeErrors(toolchain.ffmpeg, out, logFile)
      : null;
    const result = verifyConversion({
      profile: payload.profileSnapshot,
      source,
      output: { probe, inspection },
      videoDecodeErrors: decodeErrors,
    });
    if (!result.ok) {
      // 再試行は同じ結果になりやすい。直接読みなら次はコピーする形、コピーする形のautoなら次は2段階方式になる
      const message = `変換の検証に合格しなかった：${result.failures.join('、')}`;
      throw directPlan === null ? new Error(message) : new DirectSourceError(message);
    }
    // 直接読みでは、出来上がりの映像のPIDが元と同じか（tsreplaceの版で、置き換えた映像のPIDが変わった例がある。docs/design/convert-direct.md §3.2）。
    // 違えば不合格にし、次の試行はコピーする形にする
    const sourcePid = directPlan?.headProbe.video?.pid ?? null;
    if (directPlan !== null && sourcePid !== null && probe.video?.pid !== sourcePid) {
      const got = probe.video?.pid;
      throw new DirectSourceError(
        `出来上がりの映像のPIDが元と違う（元0x${sourcePid.toString(16)} / 変換後${got === undefined || got === null ? '不明' : `0x${got.toString(16)}`}）`,
      );
    }
    return { ...result, probe, inspection };
  });
}

/**
 * 検証のあと、設定「データ放送を残す」がオフなら、出力からデータ放送を除く（検証は元とPMTを比べるので、除くのはあと）
 *
 * @param ctx この試行の段階が共有する値
 * @param verification 検証の結果
 * @returns 除き終えたときに解決する
 */
export async function stripOutputDataBroadcast(
  ctx: ConvertContext,
  verification: Verification,
): Promise<void> {
  const { deps, log, stage, logFile, out } = ctx;
  return stage('strip-data-broadcast', async () => {
    const removed = await stripDataBroadcast({
      tsreadex: deps.tsreadex,
      file: out,
      streamTypes: verification.inspection.streamTypes,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      logFile,
    });
    if (deps.tsreadex == null) log.warn('tsreadexがないので、データ放送を除かなかった');
    else if (removed.length === 0) log.info('番組にデータ放送がないので、除くものはなかった');
    else log.info({ pids: removed }, 'データ放送を除いた');
  });
}

/**
 * 6サムネイル（失敗しても変換は合格）
 *
 * @param ctx この試行の段階が共有する値
 * @param verification 検証の結果
 * @returns サムネイルを作れたらtrue
 */
export async function makeThumbnail(
  ctx: ConvertContext,
  verification: Verification,
): Promise<boolean> {
  const { payload, toolchain, log, stage, logFile, out, thumb } = ctx;
  return stage('thumbnail', async () => {
    try {
      // この時点ではCM解析の結果を持たない。CM解析が済んだ番組は、登録のあとに取り直す（docs/design/thumbnails.md §3）
      // 休止明けの番組は、ファイルの頭に番組の始まりより前の画がある。番組の始まりから数える
      const leadSec = Math.max(0, (payload.errorWindow?.fromMs ?? 0) / 1000);
      const at = thumbnailSeekSec(verification.probe.durationSec, null, leadSec);
      await thumbnail(toolchain.ffmpeg, out, thumb, at, logFile);
      return true;
    } catch (error) {
      log.warn({ err: error }, 'サムネイルを作れなかった');
      return false;
    }
  });
}

/**
 * 7配置
 *
 * @param ctx この試行の段階が共有する値
 * @param hasThumbnail サムネイルを作れたか
 * @returns 置いたファイルの情報
 * @throws {@link RetryLater} 保存先の空きが足りないとき
 */
export async function placeOutput(ctx: ConvertContext, hasThumbnail: boolean): Promise<MoveResult> {
  const { deps, log, stage, out, thumb, dest, state } = ctx;
  return stage('place', async () => {
    // 変換のあいだに保存先のディスクが外れたら、ルートのディスクへ置かない
    await requireStorageMarker(deps.storageGuard, 'archive', log);
    try {
      // 前の変換の区間の一覧が、置き換える実体に残らないようにする
      await rm(sectionsMetaPath(dest), { force: true });
      const result = await moveFile(out, dest);
      if (hasThumbnail) await moveFile(thumb, dest.replace(/\.ts$/, '.jpg'));
      // 映像の形式が途中で変わる番組は、区間のバイト範囲を実体の隣に置く（再生が区間ごとにHLSを作る）。書けなくても変換は成功
      const parts = state.splitInfo?.sections ?? null;
      if (parts !== null && sectionsMatchFile(parts, result.sizeBytes)) {
        try {
          const meta = sectionsMetaPath(dest);
          await writeFile(`${meta}.tmp`, JSON.stringify({ sections: parts }));
          await rename(`${meta}.tmp`, meta);
        } catch (error) {
          log.warn({ err: error }, '区間の一覧を書けなかった（再生は区間に分けずに作る）');
        }
      } else if (state.splitInfo !== null) {
        log.warn('区間の一覧を作れなかった（再生は区間に分けずに作る）');
      }
      return result;
    } catch (error) {
      if (isEnoSpace(error)) throw new RetryLater('保存先の空きが足りない', 5 * MINUTE);
      throw error;
    }
  });
}

/**
 * 登録を頼む結果とmetricsを組み立てる
 *
 * @param ctx この試行の段階が共有する値
 * @param input 登録を頼む結果の材料
 * @returns 登録を頼む結果
 */
export function buildResult(
  ctx: ConvertContext,
  { record, source, verification, moved, hasThumbnail, directPlan }: BuiltFrom,
): RegisterConvertedResult {
  const {
    deps,
    payload,
    job,
    useFallback,
    encoder,
    timeshiftSource,
    log,
    now,
    timings,
    mode,
    decoderUsed,
    dest,
    startedAt,
    state,
  } = ctx;
  // 元の映像の乱れは、番組の放送時間の中だけ数える（記録の先頭に休止中のデータが入っていることがある）
  const sourceErrors = errorsInProgram(source.inspection, payload.errorWindow);
  if (sourceErrors.excluded) {
    log.info(
      {
        teiAll: source.inspection.tei,
        ccErrorsAll: source.inspection.ccErrors,
        tei: sourceErrors.tei,
        ccErrors: sourceErrors.ccErrors,
      },
      '番組の放送時間の外の乱れを除いた',
    );
  }

  const result: RegisterConvertedResult = {
    storageId: payload.targetStorage.id,
    path: dest,
    sizeBytes: moved.sizeBytes,
    durationMs: Math.round((verification.probe.durationSec ?? 0) * 1000),
    probe: summarize(verification.probe, verification.inspection),
    sha256: moved.sha256,
    thumbnailPath: hasThumbnail ? dest.replace(/\.ts$/, '.jpg') : null,
    sourceTei: sourceErrors.tei,
    sourceCcErrors: sourceErrors.ccErrors,
    // 放送時間の窓では数えず、記録全体の数（暗号が解けていない録画は、時刻に関係なく全体が対象）
    sourceScrambled: source.inspection.scrambledPackets,
    // 全録の記録から変換したとき、変換した記録の開始時刻（頭が上書きで切り詰められていれば、積んだときより遅い）
    ...(timeshiftSource !== null && state.sourceFile === null && record.startTime > 0
      ? { recordStartMs: record.startTime }
      : {}),
    playOriginPts:
      verification.probe.startTimeSec === null
        ? null
        : secondsToPts(verification.probe.startTimeSec),
    metrics: {
      mode,
      encoder: encoder.id,
      attempt: job.attemptsMade + 1,
      stageSeconds: timings,
      totalSeconds: Math.round(((now() - startedAt) / 1000) * 10) / 10,
      inputBytes: record.size,
      outputBytes: moved.sizeBytes,
      sourceUndecodedPusi: source.inspection.undecodedPusi,
      // 放送時間の外を除いたときは、記録全体の数も残す（調べるときのため）
      ...(sourceErrors.excluded
        ? {
            sourceTeiAll: source.inspection.tei,
            sourceCcErrorsAll: source.inspection.ccErrors,
          }
        : {}),
      decoder: decoderUsed,
      // 元をコピーせず流し込んだか。コピーした理由（上書きまでの余裕が足りない、頭で決められない）も残す（効き目を測るため）
      directRead: directPlan !== null,
      // 直接読みで、流しながらsrc.tsも書き、残せる状態になったか（CMの位置を調べるため）
      ...(directPlan === null ? {} : { directCopy: state.directCopied }),
      ...(state.directSkipped === '' ? {} : { directSkipped: state.directSkipped }),
      ...(state.splitInfo === null ? {} : { resolutionSplit: state.splitInfo }),
      ...(useFallback ? { softwareFallback: true, hardwareEncoder: deps.encoder.id } : {}),
      ...(encoder.id !== 'nvenc' && payload.profileSnapshot.extraArgs.length > 0
        ? { extraArgsIgnored: payload.profileSnapshot.extraArgs.length }
        : {}),
      ...verification.facts,
      ...(payload.profileSnapshot.fpsMode === 'cfr60'
        ? {}
        : { note: `${payload.profileSnapshot.fpsMode}は未対応でcfr60で変換` }),
    },
  };
  return result;
}

/**
 * コピーした録画データを、同じ番組のCMの位置を調べるために残す（docs/design/cm-detection.md §4.22）。置いたあとなので止めない。
 * 残せなくても変換は成功（作業領域ごと消す）
 *
 * @param ctx この試行の段階が共有する値
 * @param record 準備の段で確かめた元
 * @param directPlan 直接読みの準備ができた元。直接読みでなければnull
 * @returns 残したときはその情報。残さない、または残せなければundefined
 */
export async function keepSourceForCm(
  ctx: ConvertContext,
  record: PreparedSource,
  directPlan: DirectPlan | null,
): Promise<RegisterConvertedResult['cmSource']> {
  const { deps, payload, log, cmKey, stage, src, state } = ctx;
  return stage('keep-source', async () => {
    if (
      (directPlan !== null && !state.directCopied) ||
      payload.keepSourceForCm === undefined ||
      deps.cmSources === undefined ||
      cmKey === null ||
      payload.recordingId === undefined
    ) {
      return undefined;
    }
    try {
      const kept = await keepCmSource(deps.cmSources, {
        src,
        recordingId: payload.recordingId,
        recorder: cmKey.recorder,
        recordId: cmKey.recordId,
        sizeBytes: record.size,
        startTimeMs: record.startTime,
        minFreePercent: payload.keepSourceForCm.minFreePercent,
        workSpaceFactor: WORK_SPACE_FACTOR,
      });
      if (!kept.kept) {
        log.info({ reason: kept.reason }, 'CMの位置を調べるための録画データは残さない（上限）');
        return undefined;
      }
      log.info({ sizeBytes: record.size }, 'CMの位置を調べるために録画データを残した');
      return {
        worker: deps.cmSources.worker,
        recordingId: payload.recordingId,
        recorder: cmKey.recorder,
        recordId: cmKey.recordId,
        sizeBytes: record.size,
      };
    } catch (error) {
      log.warn({ err: error }, 'CMの位置を調べるための録画データを残せなかった');
      return undefined;
    }
  });
}

/**
 * 直接読みの後始末と、作業領域の片づけ（成功・失敗・中断のどれでも、最後に必ず通る）
 *
 * @param ctx この試行の段階が共有する値
 */
export async function cleanupWork(ctx: ConvertContext): Promise<void> {
  const { deps, log, workDir, state } = ctx;
  // 直接読みの後始末：元の読みとコピーのファイルを閉じ、FIFOを消す（流し込みを始める前に失敗したときも）
  const plan = state.directPlan;
  if (plan !== null) {
    plan.pump.dispose();
    await releaseFifoWriter(plan.fifo);
    await rm(plan.fifo, { force: true });
  }
  // workerの停止で中断され、またはGPUを見失って待ちに戻したときに、コピーが済んでいるなら残す
  // （次の試行がコピーを省く）。それ以外は片づける
  const keepForResume =
    state.extracted &&
    (state.gpuLost || (deps.signal?.aborted === true && deps.keepWorkOnAbort?.() === true));
  if (keepForResume) {
    log.info('workerの停止かGPUの見失いで中断したので、取り出しが済んだ作業領域を残す');
  } else {
    await rm(workDir, { recursive: true, force: true });
  }
}
