/**
 * 「処理の状況」のCMスキップの区画が読む、キュー（Redis）の様子。
 *
 * ロゴ作り（cm-logo）と番組ごとの検出（cm-detect）の実行中のジョブと待ちの数、検出を始めない理由の材料
 * （`roles/encoder/cm-detect.ts`の`readGate`と同じキー）を読む。読むだけで、何も書かない。DBと組み合わせるのはcm-status.ts。
 *
 * @see docs/design/cm-detection.md
 * @module
 */
import { z } from 'zod';
import { parseTranscodeCount } from '@mirune/shared/domain';
import {
  type CmLogoProgress,
  cmDetectProgressSchema,
  cmLogoProgressSchema,
  redisKeys,
} from '@mirune/shared/queue';

/** BullMQのジョブの状態 */
type JobType = 'active' | 'waiting' | 'prioritized' | 'delayed';

/** ジョブのうち読むところ（BullMQのJob） */
interface JobLike {
  data: unknown;
  progress: unknown;
}

/** 読みに使うキューの操作（BullMQのQueue）。結合テストでは本物のRedisのQueueを渡す */
export interface CmQueueReader {
  /** 指定した状態のジョブを読む */
  getJobs: (types: JobType[]) => Promise<JobLike[]>;
  /** 指定した状態のジョブの数を読む */
  getJobCounts: (...types: JobType[]) => Promise<Record<string, number>>;
}

/** キューの様子を読むための接続 */
export interface CmQueueSources {
  /** ロゴ作りのキュー */
  cmLogo: CmQueueReader;
  /** 番組ごとの検出のキュー */
  cmDetect: CmQueueReader;
  /** 急ぎの変換のキュー */
  convertUrgent: { getJobCountByTypes: (...types: JobType[]) => Promise<number> };
  /** 急ぎでない変換。変換が終わってから調べる番組の待機の理由に使う（古い呼び出しは渡さない） */
  convert?: { getJobCountByTypes: (...types: JobType[]) => Promise<number> };
  /** Redisの読み取り */
  redis: {
    exists: (key: string) => Promise<number>;
    get: (key: string) => Promise<string | null>;
  };
}

/** 実行中のロゴ作りのジョブ */
export interface CmLogoJobSnapshot {
  /** ロゴのID */
  logoId: number;
  /** logo-frames（候補の場面）、logo-scan（解析）、logo-check（確かめ）。知らない種類もそのまま */
  kind: string;
  /** 進み具合。まだ届いていなければnull */
  progress: CmLogoProgress | null;
}

/** 実行中の番組ごとの検出のジョブ */
export interface CmDetectJobSnapshot {
  /** 解析のID */
  analysisId: number;
  /** 番組のID。なければnull */
  programId: number | null;
  /** 局のID */
  channelId: number;
  /** ツールの段階（extract、index、chapter、logo、structure）。まだ届いていなければnull */
  stage: string | null;
  /** 調べているマシンの内部の名前（workers.name） */
  worker: string | null;
}

/** キューの様子 */
export interface CmQueueSnapshot {
  /** ロゴ作りの実行中のジョブと待ちの数 */
  logo: { active: CmLogoJobSnapshot[]; waiting: number };
  /** 番組ごとの検出の実行中のジョブ */
  detect: { active: CmDetectJobSnapshot[] };
  /** 番組ごとの検出を始めない理由の材料（cm-detect-gate.tsのCmDetectGateInputのうち、Redisにあるもの） */
  gate: {
    /** 変換を止めて空にしている最中か */
    draining: boolean;
    /** 急ぎの変換の待ちの数 */
    urgentWaiting: number;
    /** ロゴ作りのロックを持っているジョブがあるか */
    cmLogoBusy: boolean;
    /** マシン（workers.name）ごとの、視聴のために動いているトランスコードの数 */
    transcodes: Record<string, number>;
    /**
     * マシンごとの、いま新しい番組を受け付けている数（encoderが書くredisKeys.workerCmDetect。cmDetectAccepting）。
     * 止める理由か、変換を行う時間帯の外なら0。調べている数は引かない。書かれていない
     * マシン（古いバージョン、止まっている）は入れない（1本とみなす）
     */
    slots: Record<string, number>;
    /** 変換（急ぎ・急ぎでない）の実行中と順番待ちの数 */
    convertPending: number;
  };
}

/** 待ちとして数えるジョブの状態 */
const WAITING_TYPES: JobType[] = ['waiting', 'prioritized', 'delayed'];

/**
 * 待ちの状態のジョブの数を足す
 *
 * @param counts 状態ごとのジョブの数
 * @returns 待ちの数
 */
const sumCounts = (counts: Record<string, number>): number =>
  WAITING_TYPES.reduce((sum, type) => sum + (counts[type] ?? 0), 0);

/*
 * ジョブの中身は、画面に要る項目だけを読む（ペイロードのほかの項目が変わっても読めるように）。
 * 形が合わないもの（古いバージョンのジョブなど）は除く
 */
/** ロゴ作りのジョブのペイロードのうち、画面に要る項目 */
const logoJobData = z.object({ logoId: z.number().int().positive(), kind: z.string().max(40) });
/** 検出のジョブのペイロードのうち、画面に要る項目 */
const detectJobData = z.object({
  analysisId: z.number().int().positive(),
  programId: z.number().int().positive().nullable(),
  channelId: z.number().int().positive(),
});

/**
 * 実行中のロゴ作りのジョブを画面に要る形にする
 *
 * @param jobs 実行中のジョブ
 * @returns ジョブの様子。形が合わないジョブは除く
 */
function logoJobs(jobs: readonly JobLike[]): CmLogoJobSnapshot[] {
  return jobs.flatMap((job) => {
    const payload = logoJobData.safeParse(job.data);
    if (!payload.success) return [];
    const progress = cmLogoProgressSchema.safeParse(job.progress);
    return [
      {
        logoId: payload.data.logoId,
        kind: payload.data.kind,
        progress: progress.success ? progress.data : null,
      },
    ];
  });
}

/**
 * 実行中の番組ごとの検出のジョブを画面に要る形にする
 *
 * @param jobs 実行中のジョブ
 * @returns ジョブの様子。形が合わないジョブは除く
 */
function detectJobs(jobs: readonly JobLike[]): CmDetectJobSnapshot[] {
  return jobs.flatMap((job) => {
    const payload = detectJobData.safeParse(job.data);
    if (!payload.success) return [];
    const progress = cmDetectProgressSchema.safeParse(job.progress);
    const p = progress.success ? progress.data : null;
    return [
      {
        analysisId: payload.data.analysisId,
        programId: payload.data.programId,
        channelId: payload.data.channelId,
        stage: p?.stage ?? null,
        worker: p?.worker ?? null,
      },
    ];
  });
}

/**
 * キューの様子を読む
 *
 * @param sources キューとRedis
 * @param workerNames CMの位置を調べられるマシンの名前（視聴のトランスコードの数を読む）
 * @returns キューの様子
 */
export async function readCmQueueSnapshot(
  sources: CmQueueSources,
  workerNames: readonly string[],
): Promise<CmQueueSnapshot> {
  const [
    logoActive,
    logoCounts,
    detectActive,
    drain,
    urgent,
    lock,
    transcodes,
    slots,
    urgentPending,
    convertPending,
  ] = await Promise.all([
    sources.cmLogo.getJobs(['active']),
    sources.cmLogo.getJobCounts(...WAITING_TYPES),
    sources.cmDetect.getJobs(['active']),
    sources.redis.exists(redisKeys.convertDrain),
    // 優先度つきのジョブはprioritizedに入る（encoderのreadGateと同じ）
    sources.convertUrgent.getJobCountByTypes('waiting', 'prioritized'),
    sources.redis.exists(redisKeys.cmLogoLock),
    Promise.all(workerNames.map((name) => sources.redis.get(redisKeys.workerTranscodes(name)))),
    Promise.all(workerNames.map((name) => sources.redis.get(redisKeys.workerCmDetect(name)))),
    sources.convertUrgent.getJobCountByTypes('active'),
    sources.convert?.getJobCountByTypes('waiting', 'prioritized', 'active') ?? Promise.resolve(0),
  ]);
  return {
    logo: { active: logoJobs(logoActive), waiting: sumCounts(logoCounts) },
    detect: { active: detectJobs(detectActive) },
    gate: {
      draining: drain > 0,
      urgentWaiting: urgent,
      cmLogoBusy: lock > 0,
      transcodes: Object.fromEntries(
        workerNames.map((name, index) => [name, parseTranscodeCount(transcodes[index] ?? null)]),
      ),
      slots: Object.fromEntries(
        workerNames.flatMap((name, index) => {
          const value = Number(slots[index] ?? Number.NaN);
          return Number.isInteger(value) && value >= 0 ? [[name, value] as const] : [];
        }),
      ),
      convertPending: urgent + urgentPending + convertPending,
    },
  };
}
