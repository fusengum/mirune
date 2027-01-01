/**
 * 「処理の状況」の字幕の取り出しの1行。キュー（Redis）の待ちと実行中の数、実行中の録画を読む。
 * 読めなければ`readable: false`（Redisが落ちているとき。画面は数を出さずに、読めなかったと知らせる）。
 *
 * @see docs/design/caption-search.md §10
 * @module
 */
import type { RunningRecording } from './transcript-status-wire';

/** BullMQのジョブの状態 */
type JobType = 'active' | 'waiting' | 'prioritized' | 'delayed';

/** 実行中の録画を読む本数の上限（上の要約に出すのは1本目と、ほかの本数のみ） */
const ACTIVE_JOBS_LIMIT = 10;

/** 読みに使うキューの操作（BullMQのQueue）。結合テストでは本物のRedisのQueueを渡す */
export interface CaptionQueueReader {
  getJobCounts: (...types: JobType[]) => Promise<Record<string, number>>;
  getJobs: (
    types: JobType[],
    start?: number,
    end?: number,
  ) => Promise<({ data: unknown } | undefined)[]>;
}

/** 字幕の取り出しの1行の値 */
export interface CaptionStatus {
  /** キューを読めたか。読めなければ数は0 */
  readable: boolean;
  /** 待ち（取り出しを待つ、または少しあとに回したジョブ）の数 */
  waiting: number;
  /** 実行中のジョブの数 */
  active: number;
  /** 実行中の録画（進み具合は分からない）。古いAPIの応答にはない */
  current?: RunningRecording[];
}

/**
 * ジョブのペイロードから録画の番号を取り出す
 *
 * @param data ジョブのペイロード
 * @returns 録画の番号。読めなければnull
 */
const recordingIdOf = (data: unknown): number | null => {
  const id = (data as { recordingId?: unknown } | null)?.recordingId;
  return typeof id === 'number' && Number.isInteger(id) ? id : null;
};

/**
 * 字幕の取り出しの待ちと実行中の数、実行中の録画を読む
 *
 * @param queue caption-extractキュー
 * @returns 1行の値。読めなければ`readable: false`と0
 */
export async function loadCaptionStatus(queue: CaptionQueueReader): Promise<CaptionStatus> {
  try {
    const [counts, jobs] = await Promise.all([
      queue.getJobCounts('active', 'waiting', 'prioritized', 'delayed'),
      queue.getJobs(['active'], 0, ACTIVE_JOBS_LIMIT - 1),
    ]);
    const waiting = (counts.waiting ?? 0) + (counts.prioritized ?? 0) + (counts.delayed ?? 0);
    const current = jobs.flatMap((job) => {
      const recordingId = recordingIdOf(job?.data);
      return recordingId === null ? [] : [{ recordingId, percent: null }];
    });
    return { readable: true, waiting, active: counts.active ?? 0, current };
  } catch {
    return { readable: false, waiting: 0, active: 0, current: [] };
  }
}
