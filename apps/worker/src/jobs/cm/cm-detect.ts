/**
 * 番組ごとのCMの位置の検出（cm-detectキュー）。
 *
 * 処理するのはcm-detectキューのジョブ（`@mirune/shared/queue`の`CmDetectPayload`）で、積むのはcoordinatorである。
 * DR（放送画質）を作業領域に取り出し、dtvindex、chapter_exe、logoframe、join_logo_scpを当て、番組の範囲の補集合をCMの
 * 区間にする。安全側の規則（一致率50 %未満、CMが4割超）で使わない結果も、理由つきで登録する。
 * encoderはDBに書かないので、結果はregistryにregister-cm-segmentsで返す（同じ行・同じ試行番号の結果は1つにまとまる）。
 *
 * ツールの失敗は例外のまま返し、BullMQが再試行する。最後の試行の失敗はWorker（roles/encoder/cm-detect.ts）が登録する。
 * 作業領域の空きがないときは{@link CmDetectLater}を投げ、試行回数を使わずにやり直す。
 * 触れるのはRedis（ロゴのデータ）、mirakc AのAPI、リング、保存先、作業領域のファイル。
 *
 * @see docs/design/cm-detection.md §4.5
 * @module
 */
import { createHash } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { CM_COPY_UNREADABLE_ERROR, judgeCmSegments } from '@mirune/shared/domain';
import type { MirakcClient } from '@mirune/shared/mirakc';
import {
  type CmDetectPayload,
  type RegistryPayload,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { CmPipelineStopped, runCmPipeline, structureLabelOf } from '../../adapters/cm/pipeline';
import type { LowPriorityTools } from '../../adapters/cm/priority';
import { ensureDir, resolveExistingFileInside, resolveInside } from '../../adapters/storage';
import type { CmToolchain } from '../../adapters/toolchain';
import { CmJobFailed } from './common';
import {
  CmWorkSpaceShort,
  fetchRecord,
  fetchReservedFile,
  readConvertedOrigin,
  readRecordOrigins,
} from './fetch-record';
import type { CmSourceStore } from './shared-source';
import { timeshiftClient } from '../../adapters/timeshift-client';

/** 上書きまでの残りがこれより短ければ、取り出している間に消えるので調べない（ミリ秒。docs/design/cm-detection.md §4.5の1） */
export const CM_DETECT_OVERWRITE_MARGIN_MS = 30 * 60_000;
/** 作業領域の空きが足りないときに、もう一度見にくるまでの間（ミリ秒） */
export const CM_DETECT_NO_SPACE_DELAY_MS = 10 * 60_000;

/** 条件が整うまで待つ（作業領域の空きがない）。試行回数を使わない */
export class CmDetectLater extends Error {
  /**
   * @param message 待つ理由
   * @param delayMs やり直すまでの間（ミリ秒）
   */
  constructor(
    message: string,
    readonly delayMs: number,
  ) {
    super(message);
    this.name = 'CmDetectLater';
  }
}

/**
 * 全録から外した局の記録を読むのに要る、リングのルートディレクトリを返す。渡されていなければ、このマシンは読めない。
 *
 * @param ringRoot リングのルート。未設定ならundefined
 * @returns リングのルートディレクトリ
 * @throws Error ringRootが未設定のとき
 */
function requireRingRoot(ringRoot: string | undefined): string {
  if (ringRoot === undefined) throw new Error('リングの置き場が設定されていない');
  return ringRoot;
}

/** 検出に渡す依存（外部ツール、Redis、キュー、設定、停止のシグナル） */
export interface CmDetectDeps {
  /** ffprobeの実行ファイルのパス */
  ffprobe: string;
  /** CMのツール一式 */
  cm: CmToolchain;
  /** ツールを低い優先度で動かすためのコマンド */
  priority: LowPriorityTools;
  /** 結果を積むregistryキュー */
  registry: Pick<Queue<RegistryPayload>, 'add'>;
  /** ロゴのデータ（.lgd）を読むRedis */
  redis: Pick<Redis, 'getBuffer'>;
  /** ディレクトリの設定。ringRootは全録から外した局の記録を読むときだけ要る */
  config: { workDir: string; logDir: string; archiveRoot: string; ringRoot?: string };
  log: Logger;
  /** 止めるシグナル（workerの停止、画面の「中止」） */
  signal: AbortSignal;
  /** テストで差し替える。既定はペイロードのURLへの本物のクライアント */
  createClient?: (baseUrl: string) => MirakcClient;
  /** 現在時刻（ミリ秒）。テストで差し替える */
  now?: () => number;
  /**
   * 変換が残した録画データの保存先（docs/design/cm-detection.md §4.22）。あれば、取り出す前に使えるか確かめ、ツールの失敗（再試行）と
   * workerの停止では、取り出した（引き取った）録画データを作業領域に残して次の試行が使う。なければ毎回取り出して消す
   */
  sources?: CmSourceStore;
}

/** BullMQのジョブのうち、検出が使う部分 */
export interface CmDetectJob {
  /** ジョブのid */
  id: string;
  /** 進み具合を記録する */
  updateProgress: (progress: Record<string, unknown>) => Promise<void>;
}

type SegmentsPayload = Extract<RegistryPayload, { kind: 'register-cm-segments' }>;
/** 検出の結果（register-cm-segmentsのペイロードのうち、解析が決める部分） */
export type CmDetectResult = Pick<
  SegmentsPayload,
  | 'outcome'
  | 'skipReason'
  | 'originPts'
  | 'playOriginPts'
  | 'matchRate'
  | 'segments'
  | 'durationMs'
  | 'converted'
  | 'error'
  | 'metrics'
>;

/**
 * 作業領域（work/cm-detect-<cm_analysesの行>/）のパス。
 *
 * @param workDir 作業領域のルート（MIRUNE_WORK_DIR）
 * @param payload 検出のペイロード
 * @returns 作業領域の絶対パス
 */
export const cmDetectWorkDir = (workDir: string, payload: CmDetectPayload): string =>
  resolveInside(workDir, `cm-detect-${payload.analysisId}`);

/**
 * 結果をregistryに積む。同じ行・同じ試行番号の結果は、ジョブのidで1つにまとまる。
 *
 * @param registry registryキュー
 * @param payload 検出のペイロード
 * @param result 検出の結果
 * @param times 検出の開始と終了の時刻（ミリ秒）
 */
export async function registerCmDetect(
  registry: Pick<Queue<RegistryPayload>, 'add'>,
  payload: CmDetectPayload,
  result: CmDetectResult,
  times: { startedAtMs: number; finishedAtMs: number },
): Promise<void> {
  const body: SegmentsPayload = {
    kind: 'register-cm-segments',
    analysisId: payload.analysisId,
    attempt: payload.attempt,
    ...(payload.recordingId === undefined ? {} : { recordingId: payload.recordingId }),
    ...(payload.recorder === undefined ? {} : { recorder: payload.recorder }),
    ...(payload.recordId === undefined ? {} : { recordId: payload.recordId }),
    logoId: payload.logo.id,
    ...result,
    ...times,
  };
  await registry.add('register-cm-segments', body, {
    jobId: jobIds.registryCmDetect(payload.analysisId, payload.attempt),
  });
}

/**
 * 区間を持たない結果の共通部分を作る。
 *
 * @returns 原点・一致率・区間・長さが空の結果
 */
const empty = (): Pick<
  CmDetectResult,
  'originPts' | 'playOriginPts' | 'matchRate' | 'segments' | 'durationMs'
> => ({ originPts: null, playOriginPts: null, matchRate: null, segments: [], durationMs: null });

/**
 * 番組1つのCMの位置を検出し、結果をregistryに登録する。
 *
 * 結果を返したあと作業領域を消す。ツールの失敗（再試行）とworkerの停止では、sourcesがあり録画データがそろっていれば、
 * 作業領域に残して次の試行が使う。
 *
 * @param deps 検出の依存
 * @param payload 検出のペイロード
 * @param job BullMQのジョブ
 * @returns 検出の結果（登録したものと同じ）
 * @throws {@link CmDetectLater} 作業領域の空きが足りないとき
 * @throws Error ロゴのデータがない・中身が違うとき、ツールが失敗したとき（BullMQが再試行する）
 */
export async function runCmDetect(
  deps: CmDetectDeps,
  payload: CmDetectPayload,
  job: CmDetectJob,
): Promise<CmDetectResult> {
  const now = deps.now ?? Date.now;
  const startedAtMs = now();
  const log = deps.log.child({
    jobId: job.id,
    analysisId: payload.analysisId,
    recordingId: payload.recordingId,
    recorder: payload.recorder,
    recordId: payload.recordId,
  });
  /** 結果を返した（このあと作業領域は要らない） */
  let finished = false;
  /** 録画データが作業領域にそろった（マーカーつき） */
  let obtained = false;
  /** 録画データをどこから得たか（metricsに残す） */
  let source: 'own' | 'shared' | 'fetched' | null = null;
  const finish = async (result: CmDetectResult): Promise<CmDetectResult> => {
    finished = true;
    await registerCmDetect(deps.registry, payload, result, {
      startedAtMs,
      finishedAtMs: now(),
    });
    log.info(
      {
        outcome: result.outcome,
        skipReason: result.skipReason,
        matchRate: result.matchRate,
        segments: result.segments.length,
      },
      'CMの位置を調べた',
    );
    return result;
  };

  // 1. 上書きが近い番組は調べない（取り出している間に消える）
  if (
    payload.overwriteAtMs !== null &&
    payload.overwriteAtMs - startedAtMs < CM_DETECT_OVERWRITE_MARGIN_MS
  ) {
    // 前の試行が残した録画データがあれば、もう要らない
    await rm(cmDetectWorkDir(deps.config.workDir, payload), { recursive: true, force: true });
    return finish({ outcome: 'skipped', skipReason: 'overwritten', ...empty(), metrics: {} });
  }
  // ロゴのデータ（coordinatorがRedisに置いたもの）。sha256で照合する。なければ再試行（coordinatorが置き直す）
  const lgd = await deps.redis.getBuffer(redisKeys.cmLogoLgd(payload.logo.id));
  if (lgd === null || createHash('sha256').update(lgd).digest('hex') !== payload.logo.sha256) {
    throw new Error('ロゴのデータが見つからないか、中身が違う');
  }

  const workDir = cmDetectWorkDir(deps.config.workDir, payload);
  const logFile = join(deps.config.logDir, 'jobs', `${job.id}.log`);
  const client = (deps.createClient ?? ((baseUrl: string) => timeshiftClient(baseUrl)))(
    payload.mirakcABaseUrl,
  );
  const progress = (stage: string) => {
    void job.updateProgress({ stage }).catch(() => undefined);
  };
  if (deps.sources === undefined) {
    await rm(workDir, { recursive: true, force: true });
    await ensureDir(workDir);
  }
  try {
    // 2. 取り出し（変換が残した録画データがあれば、それを使う。docs/design/cm-detection.md §4.22）
    progress('extract');
    let src: string;
    try {
      // 予約で録ったDRは全録の記録ではないので、ファイルをコピーして読む（docs/design/cm-detection.md §4.27）。ほかは全録の記録（リング、コピーを含む）
      const fetched =
        payload.file !== undefined
          ? await fetchReservedFile({
              path: payload.file.path,
              archiveRoot: deps.config.archiveRoot,
              workDir,
              signal: deps.signal,
              ...(payload.expectedSizeBytes > 0
                ? { expectedSizeBytes: payload.expectedSizeBytes }
                : {}),
            })
          : await fetchRecord({
              client,
              ...(payload.recordingId === undefined ? {} : { recordingId: payload.recordingId }),
              recorder: payload.recorder ?? '',
              recordId: payload.recordId ?? 0,
              workDir,
              signal: deps.signal,
              ...(payload.expectedSizeBytes > 0
                ? { expectedSizeBytes: payload.expectedSizeBytes }
                : {}),
              ...(deps.sources === undefined ? {} : { sources: deps.sources }),
              // 全録から外した局の記録は、リングを直接読む（このマシンにリングがなければ、coordinatorの積み先で弾く）
              ...(payload.ring === undefined
                ? {}
                : { ring: { ...payload.ring, ringRoot: requireRingRoot(deps.config.ringRoot) } }),
              // 「残す」でコピーした放送画質は、記録が読めないときにコピーのファイルを読む（docs/design/cm-detection.md §4.26）
              ...(payload.archive === undefined
                ? {}
                : {
                    archive: { path: payload.archive.path, archiveRoot: deps.config.archiveRoot },
                  }),
            });
      src = fetched.src;
      obtained = true;
      if (fetched.reused !== null) {
        log.info({ reused: fetched.reused }, '録画データを取り出さずに、残っていたものを使う');
      }
      source = fetched.reused ?? 'fetched';
    } catch (error) {
      if (error instanceof CmWorkSpaceShort) {
        throw new CmDetectLater(error.message, CM_DETECT_NO_SPACE_DELAY_MS);
      }
      if (error instanceof CmJobFailed && error.reason === 'record_gone') {
        return await finish({
          outcome: 'skipped',
          skipReason: 'overwritten',
          ...empty(),
          // コピーがあったのに読めなかった：片づけが同じ行を繰り返し調べ直さないよう、決まった文にする（docs/design/cm-detection.md §4.26）
          error: payload.archive === undefined ? error.message : CM_COPY_UNREADABLE_ERROR,
          metrics: {},
        });
      }
      throw error;
    }

    // 3. 時刻の原点
    const origins = await readRecordOrigins(deps.ffprobe, src, logFile);

    // 4. 索引と解析
    const logo = join(workDir, 'logo.lgd');
    await writeFile(logo, lgd);
    let result;
    try {
      result = await runCmPipeline({
        toolchain: deps.cm,
        priority: deps.priority,
        workDir,
        media: src,
        logo,
        logFile,
        signal: deps.signal,
        onStage: progress,
        afterIndex: (info) =>
          info.width === payload.logo.frameWidth && info.height === payload.logo.frameHeight,
      });
    } catch (error) {
      if (error instanceof CmPipelineStopped) {
        return await finish({
          outcome: 'skipped',
          skipReason: 'size_mismatch',
          ...empty(),
          ...origins,
          error: `録画の大きさ（${error.info.width}×${error.info.height}）がロゴ（${payload.logo.frameWidth}×${payload.logo.frameHeight}）と違う`,
          metrics: { frames: error.info.frameCount },
        });
      }
      throw error;
    }

    // 5・6. 区間（フレーム番号 × フレームの長さ。format.start_timeから）と後処理
    const matchRate = Math.min(1, Math.max(0, result.matchRate));
    const judgement = judgeCmSegments({
      program: result.programMs,
      durationMs: result.durationMs,
      matchRate,
    });
    const segments = judgement.segments.map((segment) => {
      const label = structureLabelOf(segment, result.structure, result.info);
      return { ...segment, ...(label === undefined ? {} : { label }) };
    });

    // 7. 変換済みの再生の原点（以前に変換した番組）
    let converted: CmDetectResult['converted'];
    if (payload.converted !== undefined) {
      try {
        const path = await resolveExistingFileInside(
          deps.config.archiveRoot,
          payload.converted.path,
        );
        const playOriginPts = await readConvertedOrigin(deps.ffprobe, path, logFile);
        if (playOriginPts !== null)
          converted = { mediaId: payload.converted.mediaId, playOriginPts };
      } catch (error) {
        log.warn({ err: error }, '変換済みの再生の原点を読めなかった（検出は続ける）');
      }
    }

    // 8. 登録
    const cpu = { ...result.timings };
    return await finish({
      outcome: judgement.ok ? 'done' : 'skipped',
      ...(judgement.ok ? {} : { skipReason: judgement.reason }),
      originPts: origins.originPts,
      playOriginPts: origins.playOriginPts,
      matchRate,
      segments,
      durationMs: result.durationMs,
      ...(converted === undefined ? {} : { converted }),
      metrics: {
        timings: cpu,
        frames: result.info.frameCount,
        segments: segments.length,
        cmMs: segments.reduce((sum, s) => sum + (s.endMs - s.startMs), 0),
        source,
        elapsedSec: Math.round((now() - startedAtMs) / 100) / 10,
        // 構成を使う後処理（docs/design/cm-detection.md §4.30）を、ためた結果で評価するため。[始め, 終わり, ロゴの秒, 名前]
        frameRate: [result.info.frameRate.numerator, result.info.frameRate.denominator],
        structure: result.structure.map((row) => [
          row.startFrame,
          row.endFrame,
          row.logoSeconds,
          row.label,
        ]),
      },
    });
  } finally {
    // ツールの失敗（再試行）とworkerの停止では、そろった録画データを残して次の試行が使う（最後の試行の失敗はWorkerが消す）
    // 予約で録ったDRのコピーはマーカーがなく次の試行が使えないので、残さない
    const keep = deps.sources !== undefined && payload.file === undefined && obtained && !finished;
    if (keep) log.info('次の試行のために、録画データを作業領域に残す');
    else await rm(workDir, { recursive: true, force: true });
  }
}
