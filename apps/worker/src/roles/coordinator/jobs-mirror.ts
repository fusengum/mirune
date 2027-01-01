/**
 * 変換ジョブの進み具合と結果を、jobsとprogram_mediaに反映する。
 *
 * 対象のキューは`convert`・`convert-urgent`・`convert-ring`（ペイロードは`@mirune/shared/queue`の`convertPayloadSchema`）。
 * キューのイベント（active・progress・completed・failed）を購読するだけで、ジョブは積まない（積むのは突き合わせなど）。
 * キュー本体の再試行はBullMQに任せ、jobsは履歴と画面（処理の状況）のための反映である。再試行が尽きて最後まで失敗したら、
 * program_mediaを`failed`にして通知を出し、DR（放送画質）を残す対象なら突き合わせを積む。
 *
 * @see docs/design/skeleton.md §4.4
 * @module
 */
import { and, eq, inArray } from 'drizzle-orm';
import { type Job, type Queue, QueueEvents } from 'bullmq';
import { jobs, programMedia, programs, workers } from '@mirune/shared/db';
import { isUndecodedFailure } from '@mirune/shared/domain';
import {
  BULL_PREFIX,
  type ConvertPayload,
  convertProgressSchema,
  jobIds,
  queueNames,
} from '@mirune/shared/queue';
import type { Redis } from 'ioredis';
import type { Deps } from './deps';
import { raiseNotification } from './notify';
import { type ConvertFailedDr, convertFailedMessage } from './notify-messages';
import { handleUndecodedFailure } from './undecoded';

/** 変換のキュー */
type ConvertQueue = Queue<ConvertPayload>;

/** 完了していないjobsの状態 */
const OPEN = ['queued', 'active'] as const;

/** 進み具合をjobs.metricsに置くときの形。画面「処理の状況」が読む（apps/web/src/lib/convert-status.ts） */
export interface JobProgressMetrics {
  progress: {
    /** 進み具合（0〜100）。分からなければnull */
    percent: number | null;
    /** 終わるまでの残り秒数。分からなければnull */
    etaSec: number | null;
    /** 進み具合を受けた時刻（ISO 8601） */
    at: string;
    /** 暗号のまま録られた録画を解き直している間のみtrue */
    redecoding?: true;
  };
}

/**
 * 変換ジョブの進み具合をjobsとprogram_mediaに反映する（docs/design/skeleton.md §4.4）。履歴と画面用で、キュー本体はBullMQ。
 *
 * @param deps coordinatorの依存
 * @param connection QueueEventsに使うRedisの接続
 * @returns 購読を止める関数を持つオブジェクト
 */
export function startJobsMirror(deps: Deps, connection: Redis): { stop: () => Promise<void> } {
  const { db, log } = deps;
  const sources: { events: QueueEvents; queue: ConvertQueue }[] = [
    {
      events: new QueueEvents(queueNames.convert, { connection, prefix: BULL_PREFIX }),
      queue: deps.queues.convert,
    },
    {
      events: new QueueEvents(queueNames.convertUrgent, { connection, prefix: BULL_PREFIX }),
      queue: deps.queues.convertUrgent,
    },
    // 全録から外した局の録画の変換（リングが見えるencoderだけが取る）
    {
      events: new QueueEvents(queueNames.convertRing, { connection, prefix: BULL_PREFIX }),
      queue: deps.queues.convertRing,
    },
  ];

  /** 進み具合に添えられたマシンの名前 → workersの行。一度引いたら覚える（名前は変わらない） */
  const workerIds = new Map<string, number>();
  const workerIdOf = async (name: string): Promise<number | null> => {
    const known = workerIds.get(name);
    if (known !== undefined) return known;
    const [row] = await db.select({ id: workers.id }).from(workers).where(eq(workers.name, name));
    if (row === undefined) return null;
    workerIds.set(name, row.id);
    return row.id;
  };
  /** ジョブごとの、最後にprogram_mediaに反映した段階。段階が変わったときだけ書く（割合は5秒おきに届く） */
  const mirroredStage = new Map<string, string>();

  const guard = (what: string, run: () => Promise<void>) => {
    run().catch((error: unknown) => {
      log.error({ err: error }, `jobsに写せなかった：${what}`);
    });
  };

  for (const { events, queue } of sources) {
    events.on('active', ({ jobId }) => {
      guard('active', async () => {
        const job = await queue.getJob(jobId);
        if (job === undefined) return;
        await db
          .update(jobs)
          .set({ state: 'active', attempt: job.attemptsMade + 1, startedAt: deps.now() })
          .where(and(eq(jobs.mediaId, job.data.mediaId), inArray(jobs.state, OPEN)));
        log.info(
          { jobId, mediaId: job.data.mediaId, programId: job.data.programId, queue: queue.name },
          '変換が始まった',
        );
      });
    });

    events.on('progress', ({ jobId, data }) => {
      guard('progress', async () => {
        const progress = convertProgressSchema.safeParse(data);
        const job = await queue.getJob(jobId);
        if (!progress.success || job === undefined) return;
        const { stage, percent, etaSec, worker, redecoding } = progress.data;
        const metrics: JobProgressMetrics = {
          progress: {
            percent: percent ?? null,
            etaSec: etaSec ?? null,
            at: deps.now().toISOString(),
            ...(redecoding === true ? { redecoding: true as const } : {}),
          },
        };
        const workerId = worker === undefined ? null : await workerIdOf(worker);
        await db
          .update(jobs)
          .set({ metrics, ...(workerId === null ? {} : { workerId }) })
          .where(and(eq(jobs.mediaId, job.data.mediaId), inArray(jobs.state, OPEN)));
        if (mirroredStage.get(jobId) === stage) return;
        mirroredStage.set(jobId, stage);
        await db
          .update(programMedia)
          .set({ status: stage })
          .where(
            and(
              eq(programMedia.id, job.data.mediaId),
              inArray(programMedia.status, ['queued', 'extracting', 'encoding', 'verifying']),
            ),
          );
      });
    });

    events.on('completed', ({ jobId }) => {
      guard('completed', async () => {
        mirroredStage.delete(jobId);
        const job = await queue.getJob(jobId);
        if (job === undefined) return;
        // 利用者が取り消した変換をencoderが止めた（失敗でも完了でもない）。履歴は取り消しにする。行は画面の操作で取り消し済み
        if (isCancelledResult(job.returnvalue)) {
          await db
            .update(jobs)
            .set({ state: 'cancelled', finishedAt: deps.now(), metrics: null })
            .where(and(eq(jobs.mediaId, job.data.mediaId), inArray(jobs.state, OPEN)));
          log.info(
            { jobId, mediaId: job.data.mediaId, programId: job.data.programId },
            '変換の取り消しが済んだ',
          );
          return;
        }
        // 変換版の行をreadyにするのはregistryの登録だけ。ここは履歴だけ
        await db
          .update(jobs)
          .set({ state: 'completed', finishedAt: deps.now() })
          .where(and(eq(jobs.mediaId, job.data.mediaId), inArray(jobs.state, OPEN)));
        log.info(
          { jobId, mediaId: job.data.mediaId, programId: job.data.programId },
          '変換のジョブが完了した',
        );
      });
    });

    // 「あとで」にされた（記録がまだ書かれている、空きがない、workerの停止）。試行回数は使っていない
    events.on('delayed', ({ jobId }) => {
      guard('delayed', async () => {
        mirroredStage.delete(jobId);
        const job = await queue.getJob(jobId);
        if (job === undefined) return;
        await db
          .update(jobs)
          .set({ state: 'queued', metrics: null })
          .where(and(eq(jobs.mediaId, job.data.mediaId), eq(jobs.state, 'active')));
        await db
          .update(programMedia)
          .set({ status: 'queued' })
          .where(
            and(
              eq(programMedia.id, job.data.mediaId),
              inArray(programMedia.status, ['extracting', 'encoding', 'verifying']),
            ),
          );
        log.info(
          { jobId, mediaId: job.data.mediaId, programId: job.data.programId },
          '変換をあとに回した',
        );
      });
    });

    events.on('failed', ({ jobId, failedReason }) => {
      guard('failed', async () => {
        mirroredStage.delete(jobId);
        const job = await queue.getJob(jobId);
        if (job === undefined) return;
        await mirrorFailure(deps, job, failedReason);
      });
    });
  }

  return {
    stop: async () => {
      await Promise.all(sources.map(({ events }) => events.close()));
    },
  };
}

/**
 * encoderが取り消しで止めたジョブの戻り値（`{ cancelled: true }`）か。
 *
 * @param value ジョブの戻り値
 * @returns 取り消しの戻り値ならtrue
 */
function isCancelledResult(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { cancelled?: unknown }).cancelled === true
  );
}

/**
 * 変換ジョブの失敗をjobsとprogram_mediaに反映する。再試行が残っていれば待ちに戻し、尽きていれば`failed`にして通知する。
 * 暗号を解けていない録画の失敗は、変換の失敗とは別の通知にする。
 *
 * @param deps coordinatorの依存
 * @param job 失敗したジョブ
 * @param reason 失敗の理由
 */
export async function mirrorFailure(
  deps: Deps,
  job: Job<ConvertPayload>,
  reason: string,
): Promise<void> {
  const { db, now, log } = deps;
  const mediaId = job.data.mediaId;
  // 再試行が残っていればdelayed、尽きたかUnrecoverableErrorならfailedのままになる
  const final = (await job.getState()) === 'failed';

  if (!final) {
    log.warn(
      { jobId: job.id, mediaId, programId: job.data.programId, attempt: job.attemptsMade, reason },
      '変換が失敗した。再試行を待つ',
    );
    // 再試行を待つ
    await db
      .update(jobs)
      .set({ state: 'queued', attempt: job.attemptsMade, error: reason, metrics: null })
      .where(and(eq(jobs.mediaId, mediaId), inArray(jobs.state, OPEN)));
    await db
      .update(programMedia)
      .set({ status: 'queued' })
      .where(
        and(
          eq(programMedia.id, mediaId),
          inArray(programMedia.status, ['extracting', 'encoding', 'verifying']),
        ),
      );
    return;
  }

  await db
    .update(jobs)
    .set({
      state: 'failed',
      attempt: job.attemptsMade,
      error: reason,
      finishedAt: now(),
      metrics: null,
    })
    .where(and(eq(jobs.mediaId, mediaId), inArray(jobs.state, OPEN)));
  const failed = await db
    .update(programMedia)
    .set({ status: 'failed' })
    .where(
      and(
        eq(programMedia.id, mediaId),
        inArray(programMedia.status, ['queued', 'extracting', 'encoding', 'verifying']),
      ),
    )
    .returning({
      programId: programMedia.programId,
      recordedTo: programMedia.recordedTo,
      recordingId: programMedia.recordingId,
    });
  const programId = failed[0]?.programId;
  if (programId === undefined) return;

  // 暗号を解けていない録画は、変換の失敗とは別の通知にする（原因はカードリーダーかカードで、番組ではない）。
  // 続けてpcscdの起動し直しを要求する（後から挿したカードリーダーを拾わせる）
  if (isUndecodedFailure(reason)) {
    await handleUndecodedFailure(deps, {
      mediaId,
      programId,
      reason,
      recordedTo: failed[0]?.recordedTo ?? null,
    });
    log.error({ mediaId, reason }, '暗号を解けていない録画で変換が失敗した（再試行しない）');
    return;
  }

  const [program] = await db.select().from(programs).where(eq(programs.id, programId));
  const dr = await drNoteOf(deps, failed[0]?.recordingId ?? null);
  await raiseNotification(deps, {
    kind: 'convert_failed',
    severity: 'error',
    message: convertFailedMessage(program?.name ?? String(programId), dr),
    payload: { mediaId, programId, reason, attempts: job.attemptsMade },
    dedupeKey: `convert_failed:${mediaId}`,
  });
  log.error({ mediaId, reason }, '変換が規定回数失敗した');
  // DRを保存先へ残すマーカーは、突き合わせが付ける（1か所）。5分ごとの定期を待たず、すぐ動かす
  if (dr === 'keeping') {
    await deps.queues.reconcile
      .add('reconcile', { recorder: null }, { jobId: jobIds.reconcile(null), delay: 2_000 })
      .catch((error: unknown) => {
        log.warn({ err: error }, 'DR（放送画質）を残す突き合わせの合図を積めなかった');
      });
  }
}

/**
 * 最終失敗のとき、同じ録画のDR（放送画質）がどうなるか（通知の文に添える。docs/design/convert-failed-dr.md §7.1）。
 *
 * @param deps coordinatorの依存
 * @param recordingId 録画のID。録画に紐づかない変換ならnull
 * @returns DRの扱い。残してある`kept`、これから残す`keeping`、残らない`gone`、DRがなければnull
 */
async function drNoteOf(deps: Deps, recordingId: number | null): Promise<ConvertFailedDr> {
  if (recordingId === null) return null;
  const [dr] = await deps.db
    .select({ status: programMedia.status, deletedAt: programMedia.deletedAt })
    .from(programMedia)
    .where(and(eq(programMedia.recordingId, recordingId), eq(programMedia.kind, 'broadcast')));
  if (dr === undefined) return null;
  if (['copied', 'recorded', 'recording_file'].includes(dr.status) && dr.deletedAt === null) {
    return 'kept';
  }
  if (['available', 'detached'].includes(dr.status) && dr.deletedAt === null) return 'keeping';
  return 'gone';
}
