/**
 * 音声の文字起こしの投入・登録・片づけ。
 *
 * 投入はtranscribeキューで、ペイロードは`transcribePayloadSchema`（`@mirune/shared/queue`）。起こすのはencoder、
 * 結果と進みはregistryキューの`register-transcript`・`transcript-progress`（`registryPayloadSchema`）で受ける。
 * encoderはDBに書かないので、recording_transcriptsと音声の行（caption_linesのsource = 'audio'）を書くのはここだけ。
 * 字幕の取り出し（caption-extract.ts）と同じ作りで、積む側は突き合わせ（`syncTranscribes`）。
 *
 * 投入（enqueueTranscribes）：変換済みか、ファイルで残るDRを持つ録画で、選んだジャンルで（通販は除く）、まだ起こしていないものを、
 * 字幕の取り出しが決まってから積む。字幕のない録画が先、その中で放送が新しい順。待ち（queued）は4件まで。文字起こしを受けるencoder
 * （asrのキーがreadyのもの）がなければ積まない。手順のバージョンが古い録画、使った字幕が変わった録画、別の実体が使えるようになった
 * 失敗の録画は、attemptを進めて積み直す。ジョブがキューから消えた待ちの行も積み直す。ジョブIDにattemptを含めるので、
 * 同じ番号の二重投入はBullMQが弾く。
 * 片づけ（sweepTranscribes）：オフなら待ちを取り下げる（起こし済みは残す）。ジャンルを外した録画は、待ちの取り下げと、行・音声の行の削除。
 * 登録（registerTranscript・registerTranscriptProgress）：attemptが古い結果は捨てる。何度届いても結果は同じ（冪等）。
 *
 * @see docs/design/transcript-search.md §7.3
 * @see docs/design/transcript-search.md §7.4
 * @see docs/design/transcript-search.md §7.5
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  captionLines,
  listTranscriptCandidates,
  readCaptionGenres,
  programs,
  readTranscriptSettings,
  recordingTranscripts,
  recordings,
} from '@mirune/shared/db';
import {
  TRANSCRIPT_METHOD_VERSION,
  TRANSCRIPT_MODEL,
  TRANSCRIPT_QUEUE_LIMIT,
  isAllTranscriptGenres,
  isCaptionTarget,
  isTranscriptTarget,
  parseProgramGenres,
} from '@mirune/shared/domain';
import {
  type RegistryPayload,
  type TranscribePayload,
  TRANSCRIPTS_BACKLOG_TTL_SECONDS,
  jobIds,
  readAsrStatuses,
  redisKeys,
} from '@mirune/shared/queue';
import { numberOf } from './asr-jobs';
import { insertLines } from './caption-extract';
import type { Deps } from './deps';

/** ジョブがキューから消えた待ちの行を、積み直すまでの猶予（積んだばかりを二重に積まないため） */
const LOST_JOB_GRACE_MS = 10 * 60_000;

/** registryキューのペイロードのうち、文字起こしに関するもの */
type TranscriptRegistryPayload = Extract<
  RegistryPayload,
  { kind: 'register-transcript' | 'transcript-progress' }
>;

/**
 * registryキューのペイロードが、文字起こしに関するものかを判定する。
 *
 * @param payload registryキューのペイロード
 * @returns 文字起こしの登録または進みなら`true`
 */
export const isTranscriptRegistryPayload = (
  payload: RegistryPayload,
): payload is TranscriptRegistryPayload =>
  payload.kind === 'register-transcript' || payload.kind === 'transcript-progress';

/**
 * 重なりの決まりに使う字幕のattemptを返す。行が1つもない（なし・失敗で空・待ち）なら使わない。
 *
 * @param cap 字幕の取り出しの状態
 * @returns 使えるときはその字幕のattempt、使えないときは`null`
 */
const usableCaptionAttempt = (cap: {
  status: string | null;
  attempt: number | null;
  lineCount: number | null;
  originPts: number | null;
}): number | null =>
  cap.status !== null &&
  cap.status !== 'queued' &&
  cap.attempt !== null &&
  (cap.lineCount ?? 0) > 0 &&
  cap.originPts !== null
    ? cap.attempt
    : null;

/** 文字起こしの候補の録画（`listTranscriptCandidates`の1行） */
type Candidate = Awaited<ReturnType<typeof listTranscriptCandidates>>[number];

/**
 * 文字起こしのジョブのペイロードを作る。使える字幕があれば、重なりの決まりのために一緒に渡す。
 *
 * @param deps DB
 * @param row 起こす実体（候補の行に、ファイルのパスと保存先を足したもの）
 * @param attempt 起こしの試行の番号
 * @returns transcribeキューのペイロード
 */
async function payloadOf(
  deps: Deps,
  row: Candidate & { path: string; storageId: number },
  attempt: number,
): Promise<TranscribePayload> {
  const captionsAttempt = usableCaptionAttempt({
    status: row.capStatus,
    attempt: row.capAttempt,
    lineCount: row.capLineCount,
    originPts: row.capOriginPts,
  });
  let captions: TranscribePayload['captions'] = null;
  if (captionsAttempt !== null && row.capOriginPts !== null) {
    const lines = await deps.db
      .select({ startMs: captionLines.startMs, text: captionLines.text })
      .from(captionLines)
      .where(and(eq(captionLines.recordingId, row.recordingId), eq(captionLines.source, 'caption')))
      .orderBy(asc(captionLines.startMs), asc(captionLines.id));
    captions = {
      attempt: captionsAttempt,
      originPts: row.capOriginPts,
      lines: lines.map((line) => [line.startMs, line.text] as [number, string]),
    };
  }
  return {
    recordingId: row.recordingId,
    attempt,
    mediaId: row.id,
    file: { storageId: row.storageId, path: row.path },
    expectedSizeBytes: row.sizeBytes ?? 0,
    captions,
  };
}

/**
 * 文字起こしのジョブをtranscribeキューに積む。ジョブIDは録画とattemptで決まる。
 *
 * @param deps キュー
 * @param payload 積むペイロード
 */
async function addJob(deps: Deps, payload: TranscribePayload): Promise<void> {
  await deps.queues.transcribe.add('transcribe', payload, {
    jobId: jobIds.transcribe(payload.recordingId, payload.attempt),
  });
}

/**
 * 文字起こしを受けるencoder（asrのキーがready）がいるかを調べる。
 *
 * @param deps Redis
 * @returns いれば`true`
 */
async function hasReadyEncoder(deps: Deps): Promise<boolean> {
  const statuses = await readAsrStatuses(deps.redis);
  return statuses.some((s) => s.status.state === 'ready');
}

/**
 * 文字起こしする録画を積む。待っている録画の数は、Redisに置く（`redisKeys.transcriptsBacklog`）。
 *
 * @param deps coordinatorの依存
 * @returns 積んだ数（積み直しを含む）
 */
export async function enqueueTranscribes(deps: Deps): Promise<number> {
  const { db, log, redis } = deps;
  const settings = await readTranscriptSettings(db);
  if (!settings.enabled) {
    await redis.del(redisKeys.transcriptsBacklog);
    return 0;
  }
  const captionGenres = await readCaptionGenres(db);
  const [waiting] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(recordingTranscripts)
    .where(eq(recordingTranscripts.status, 'queued'));
  let budget = TRANSCRIPT_QUEUE_LIMIT - (waiting?.count ?? 0);
  const lostBefore = deps.now().getTime() - LOST_JOB_GRACE_MS;

  // 受けるencoderがいなければ、新しく積まない（待ちのジョブは動かさない）
  let canQueue: boolean | undefined;
  const encoderReady = async (): Promise<boolean> => (canQueue ??= await hasReadyEncoder(deps));

  let backlog = 0;
  let queued = 0;
  for (const row of await listTranscriptCandidates(db)) {
    if (row.path === null || row.storageId === null) continue;
    const genres = parseProgramGenres(row.genres);
    if (!isTranscriptTarget(genres, settings.genres)) continue;
    const media = { ...row, path: row.path, storageId: row.storageId };
    const status = row.trStatus;

    try {
      if (status === 'queued') {
        backlog += 1;
        // ジョブがキューから消えた待ち（キューを作り直した）を積み直す。BullMQは同じIDの二重投入を弾く
        const attempt = row.trAttempt ?? 0;
        if (
          (row.trUpdatedAt?.getTime() ?? 0) < lostBefore &&
          (await deps.queues.transcribe.getJob(jobIds.transcribe(row.recordingId, attempt))) ===
            undefined
        ) {
          await addJob(deps, await payloadOf(deps, media, attempt));
          queued += 1;
        }
        continue;
      }

      const redo =
        status !== null &&
        ((row.trMethodVersion ?? 0) < TRANSCRIPT_METHOD_VERSION ||
          (status === 'failed' && row.trSourceMediaId !== row.id) ||
          status === 'done');
      if (status !== null && !redo) continue; // 同じ実体で失敗した録画は、自動では繰り返さない
      backlog += 1;

      // 字幕の取り出しが決まるまで待つ（重なりの決まりに字幕の行が要る）
      const captionPending =
        row.capStatus === 'queued' ||
        (row.capStatus === null && isCaptionTarget(genres, captionGenres));
      if (captionPending || budget <= 0 || !(await encoderReady())) continue;

      if (status === null) {
        const [inserted] = await db
          .insert(recordingTranscripts)
          .values({
            recordingId: row.recordingId,
            status: 'queued',
            methodVersion: TRANSCRIPT_METHOD_VERSION,
            model: TRANSCRIPT_MODEL,
            sourceMediaId: row.id,
          })
          .onConflictDoNothing()
          .returning({ attempt: recordingTranscripts.attempt });
        if (inserted === undefined) continue;
        budget -= 1;
        queued += 1;
        await addJob(deps, await payloadOf(deps, media, inserted.attempt));
        continue;
      }

      const [reset] = await db
        .update(recordingTranscripts)
        .set({
          status: 'queued',
          attempt: (row.trAttempt ?? 0) + 1,
          methodVersion: TRANSCRIPT_METHOD_VERSION,
          model: TRANSCRIPT_MODEL,
          sourceMediaId: row.id,
          progressMs: 0,
          error: null,
        })
        .where(
          and(
            eq(recordingTranscripts.recordingId, row.recordingId),
            eq(recordingTranscripts.attempt, row.trAttempt ?? 0),
          ),
        )
        .returning({ attempt: recordingTranscripts.attempt });
      if (reset === undefined) continue;
      budget -= 1;
      queued += 1;
      await addJob(deps, await payloadOf(deps, media, reset.attempt));
    } catch (error) {
      // 行はqueuedのまま残るので、あとの突き合わせが積み直す
      log.error({ err: error, recordingId: row.recordingId }, '文字起こしを積めなかった');
    }
  }

  await redis
    .set(
      redisKeys.transcriptsBacklog,
      JSON.stringify({ count: backlog, at: deps.now().getTime() }),
      'EX',
      TRANSCRIPTS_BACKLOG_TTL_SECONDS,
    )
    .catch((error: unknown) => {
      log.warn({ err: error }, '文字起こしを待つ録画の数を置けなかった');
    });
  if (queued > 0) log.info({ queued }, '文字起こしする録画を積んだ');
  return queued;
}

/**
 * 待ちのジョブをキューから外す。
 *
 * @param deps キュー
 * @param recordingId 録画のID
 * @param attempt 起こしの試行の番号
 */
async function removeQueuedJob(deps: Deps, recordingId: number, attempt: number): Promise<void> {
  const job = await deps.queues.transcribe.getJob(jobIds.transcribe(recordingId, attempt));
  // 動いているジョブは外せない（ロックされている）。結果は登録されずに捨てられる
  await job?.remove().catch(() => undefined);
}

/**
 * 片づける。オフなら待ちを取り下げる（待ちの行を消す。起こし済みの行は残す）。選んだジャンルから外した録画は、待ちを取り下げ、
 * recording_transcriptsの行と音声の行を消す（オンかオフかによらない）。
 *
 * @param deps coordinatorの依存
 * @returns 消した録画の数
 */
export async function sweepTranscribes(deps: Deps): Promise<number> {
  const { db, log } = deps;
  const settings = await readTranscriptSettings(db);
  let removed = 0;

  if (!settings.enabled) {
    const waiting = await db
      .select({
        recordingId: recordingTranscripts.recordingId,
        attempt: recordingTranscripts.attempt,
        lineCount: recordingTranscripts.lineCount,
      })
      .from(recordingTranscripts)
      .where(eq(recordingTranscripts.status, 'queued'));
    for (const row of waiting) await removeQueuedJob(deps, row.recordingId, row.attempt);
    if (waiting.length > 0) {
      await db.transaction(async (tx) => {
        // 起こし直しの待ち（前の結果の行がある）は、前の結果を残して「起こし済み」に戻す。オンに戻したら、手順のバージョンを
        // 古いものにして、起こし直す。前の結果がないものは行ごと消す
        const redo = waiting.filter((row) => row.lineCount > 0).map((row) => row.recordingId);
        const fresh = waiting.filter((row) => row.lineCount === 0).map((row) => row.recordingId);
        if (redo.length > 0) {
          await tx
            .update(recordingTranscripts)
            .set({ status: 'done', methodVersion: 0, progressMs: 0 })
            .where(inArray(recordingTranscripts.recordingId, redo));
        }
        if (fresh.length > 0) {
          await tx
            .delete(recordingTranscripts)
            .where(inArray(recordingTranscripts.recordingId, fresh));
        }
      });
      log.info({ waiting: waiting.length }, '文字起こしがオフなので、待ちを取り下げた');
    }
  }

  // すべてのジャンルを選んでいれば、通販のほかは外れる録画がない（通販の行は作らない）
  if (isAllTranscriptGenres(settings.genres)) return removed;
  const rows = await db
    .select({
      recordingId: recordingTranscripts.recordingId,
      status: recordingTranscripts.status,
      attempt: recordingTranscripts.attempt,
      genres: programs.genres,
    })
    .from(recordingTranscripts)
    .innerJoin(recordings, eq(recordings.id, recordingTranscripts.recordingId))
    .innerJoin(programs, eq(programs.id, recordings.programId));
  const stale = rows.filter(
    (row) => !isTranscriptTarget(parseProgramGenres(row.genres), settings.genres),
  );
  if (stale.length === 0) return removed;
  for (const row of stale) {
    if (row.status === 'queued') await removeQueuedJob(deps, row.recordingId, row.attempt);
  }
  const staleIds = stale.map((row) => row.recordingId);
  await db.transaction(async (tx) => {
    await tx
      .delete(captionLines)
      .where(and(inArray(captionLines.recordingId, staleIds), eq(captionLines.source, 'audio')));
    await tx
      .delete(recordingTranscripts)
      .where(inArray(recordingTranscripts.recordingId, staleIds));
  });
  removed += stale.length;
  log.info({ removed: stale.length }, '文字起こしするジャンルから外した番組の文字起こしを消した');
  return removed;
}

/**
 * 突き合わせのたびに呼ぶ：片づけてから積む。片づけの失敗はログに残して、積む処理は続ける。
 *
 * @param deps coordinatorの依存
 */
export async function syncTranscribes(deps: Deps): Promise<void> {
  await sweepTranscribes(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '文字起こしの片づけに失敗した');
  });
  await enqueueTranscribes(deps);
}

/**
 * 起こした結果を登録する：その録画の音声の行を消してから入れ直し、状態を更新する（1つのトランザクション）。
 * 行がない（ジャンルから外した、オフで待ちが消えた、再生できなくなって消えた）、attemptが違う（積み直された）、待ちでない
 * （登録済みの再送）結果は捨てる。何度届いても同じ結果になる。失敗は、前の結果の行を残す。
 * 重なりの決まりはencoderが当てたあとの行が届く。metricsのdropped（捨てた区間の数）とdurationMs（番組の長さ）を、あれば記録する。
 *
 * @param deps coordinatorの依存
 * @param payload `register-transcript`のペイロード（起こした結果）
 * @returns 登録したら`registered`、捨てたら`stale`
 */
export async function registerTranscript(
  deps: Deps,
  payload: Extract<TranscriptRegistryPayload, { kind: 'register-transcript' }>,
): Promise<'registered' | 'stale'> {
  const { db, log } = deps;
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(recordingTranscripts)
      .where(eq(recordingTranscripts.recordingId, payload.recordingId))
      .for('update');
    if (row?.attempt !== payload.attempt || row.status !== 'queued') return 'stale' as const;

    let lineCount = row.lineCount;
    if (payload.outcome !== 'failed') {
      await tx
        .delete(captionLines)
        .where(
          and(eq(captionLines.recordingId, payload.recordingId), eq(captionLines.source, 'audio')),
        );
      lineCount =
        payload.outcome === 'done'
          ? await insertLines(tx, payload.recordingId, payload.lines, 'audio')
          : 0;
    }
    await tx
      .update(recordingTranscripts)
      .set({
        status: payload.outcome,
        sourceMediaId: payload.mediaId,
        model: TRANSCRIPT_MODEL,
        ...(payload.outcome === 'failed'
          ? {}
          : {
              originPts: payload.originPts,
              captionsAttempt: payload.captionsAttempt,
              durationMs: numberOf(payload.metrics.durationMs),
              droppedCount: numberOf(payload.metrics.dropped) ?? 0,
            }),
        progressMs: 0,
        lineCount,
        error: payload.outcome === 'failed' ? (payload.error ?? null) : null,
      })
      .where(eq(recordingTranscripts.recordingId, payload.recordingId));
    return 'registered' as const;
  });
  if (outcome === 'registered') {
    log.info(
      {
        recordingId: payload.recordingId,
        outcome: payload.outcome,
        lines: payload.lines.length,
        metrics: payload.metrics,
      },
      '文字起こしを登録した',
    );
  }
  return outcome;
}

/**
 * 譲ったときなどの進みを書く。待ちの行で、attemptが合うときだけ。進みは戻さない。
 *
 * @param deps DB
 * @param payload `transcript-progress`のペイロード
 * @returns 書いたら`registered`、捨てたら`stale`
 */
export async function registerTranscriptProgress(
  deps: Deps,
  payload: Extract<TranscriptRegistryPayload, { kind: 'transcript-progress' }>,
): Promise<'registered' | 'stale'> {
  const updated = await deps.db
    .update(recordingTranscripts)
    .set({ progressMs: sql`greatest(${recordingTranscripts.progressMs}, ${payload.progressMs})` })
    .where(
      and(
        eq(recordingTranscripts.recordingId, payload.recordingId),
        eq(recordingTranscripts.attempt, payload.attempt),
        eq(recordingTranscripts.status, 'queued'),
      ),
    )
    .returning({ recordingId: recordingTranscripts.recordingId });
  return updated.length > 0 ? 'registered' : 'stale';
}
