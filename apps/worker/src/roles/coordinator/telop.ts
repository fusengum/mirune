/**
 * テロップの読み取りの投入・登録・片づけ。
 *
 * 投入はtelop-ocrキューで、ペイロードは`telopOcrPayloadSchema`（`@mirune/shared/queue`）。読むのはencoder、
 * 結果と進みはregistryキューの`register-telop`・`telop-progress`（`registryPayloadSchema`）で受ける。
 * encoderはDBに書かないので、recording_telopsとテロップの行（caption_linesのsource = 'telop'）を書くのはここだけ。
 * 文字起こし（transcribe.ts）と同じ作りで、積む側は突き合わせ（`syncTelops`）。
 *
 * 投入（enqueueTelops）：変換済みか、ファイルで残るDRを持つ録画で、選んだジャンルで（通販は除く）、まだ読んでいないものを、
 * 放送が新しい順に積む。待ち（queued）は2件まで。CM解析が待ち・実行中の録画は、終わるまで積まない（ずっと出ている表示の割合を、
 * CMを除いて数えるため）。文字起こしの待ちがあるときも積まない（文字起こしが先）。テロップを受けるencoder
 * （telopのキーがreadyのもの）がなければ積まない。手順のバージョンが古い録画、別の実体が使えるようになった失敗の録画は、
 * attemptを進めて積み直す。ジョブがキューから消えた待ちの行も積み直す。ジョブIDにattemptを含めるので、同じ番号の二重投入はBullMQが弾く。
 * 片づけ（sweepTelops）：オフなら待ちを取り下げる（読み取り済みは残す）。ジャンルを外した録画は、待ちの取り下げと、行・テロップの行の削除。
 * 登録（registerTelop・registerTelopProgress）：attemptが古い結果は捨てる。何度届いても結果は同じ（冪等）。
 *
 * @see docs/design/transcript-search.md §8.3
 * @see docs/design/transcript-search.md §8.5
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  captionLines,
  cmAnalyses,
  cmLogos,
  listTelopCandidates,
  programs,
  readTelopSettings,
  recordingTelops,
  recordings,
} from '@mirune/shared/db';
import {
  TELOP_METHOD_VERSION,
  TELOP_QUEUE_LIMIT,
  foldTelopChars,
  isTelopTarget,
  parseProgramGenres,
  pickCmAnalysis,
} from '@mirune/shared/domain';
import {
  type RegistryPayload,
  type TelopOcrPayload,
  TELOPS_BACKLOG_TTL_SECONDS,
  cmSegmentSchema,
  jobIds,
  readTelopStatuses,
  redisKeys,
} from '@mirune/shared/queue';
import { numberOf } from './asr-jobs';
import { insertLines } from './caption-extract';
import type { Deps } from './deps';

/** ジョブがキューから消えた待ちの行を、積み直すまでの猶予（積んだばかりを二重に積まないため） */
const LOST_JOB_GRACE_MS = 10 * 60_000;

/** registryキューのペイロードのうち、テロップに関するもの */
type TelopRegistryPayload = Extract<RegistryPayload, { kind: 'register-telop' | 'telop-progress' }>;

/**
 * registryキューのペイロードが、テロップに関するものかを判定する。
 *
 * @param payload registryキューのペイロード
 * @returns テロップの登録または進みなら`true`
 */
export const isTelopRegistryPayload = (payload: RegistryPayload): payload is TelopRegistryPayload =>
  payload.kind === 'register-telop' || payload.kind === 'telop-progress';

/** テロップを読む候補の録画（`listTelopCandidates`の1行） */
type Candidate = Awaited<ReturnType<typeof listTelopCandidates>>[number];

/**
 * 再生に使うCM解析の区間（原点と、原点からのミリ秒の[開始, 終わり]）。選び方は再生画面・検索と同じ`pickCmAnalysis`。
 * 解析がない、使わない、区間が読めないときはnull（CMを除かずに数える）。
 *
 * @param deps DB
 * @param recordingId 録画のID
 * @returns CM解析の原点と区間。使えないときは`null`
 */
export async function cmOf(deps: Deps, recordingId: number): Promise<TelopOcrPayload['cm']> {
  const [info] = await deps.db
    .select({ channelId: programs.channelId })
    .from(recordings)
    .innerJoin(programs, eq(programs.id, recordings.programId))
    .where(eq(recordings.id, recordingId));
  if (info === undefined) return null;
  const [rows, active] = await Promise.all([
    deps.db
      .select({
        logoId: cmAnalyses.logoId,
        logoVersion: cmLogos.version,
        logoStatus: cmLogos.status,
        status: cmAnalyses.status,
        skipReason: cmAnalyses.skipReason,
        originPts: cmAnalyses.originPts,
        segments: cmAnalyses.segments,
      })
      .from(cmAnalyses)
      .innerJoin(cmLogos, eq(cmLogos.id, cmAnalyses.logoId))
      .where(and(eq(cmAnalyses.recordingId, recordingId), eq(cmLogos.channelId, info.channelId))),
    deps.db
      .select({ id: cmLogos.id })
      .from(cmLogos)
      .where(and(eq(cmLogos.channelId, info.channelId), eq(cmLogos.status, 'active')))
      .limit(1),
  ]);
  const picked = pickCmAnalysis(rows, active.length > 0);
  if (picked?.originPts == null) return null;
  const segments = cmSegmentSchema.array().safeParse(picked.segments);
  if (!segments.success || segments.data.length === 0) return null;
  return {
    originPts: picked.originPts,
    ranges: segments.data.map((s) => [s.startMs, s.endMs] as [number, number]),
  };
}

/**
 * テロップの読み取りのジョブのペイロードを作る。
 *
 * @param deps DB
 * @param row 読む実体（候補の行に、ファイルのパスと保存先を足したもの）
 * @param attempt 読み取りの試行の番号
 * @returns telop-ocrキューのペイロード
 */
async function payloadOf(
  deps: Deps,
  row: Candidate & { path: string; storageId: number },
  attempt: number,
): Promise<TelopOcrPayload> {
  return {
    recordingId: row.recordingId,
    attempt,
    mediaId: row.id,
    file: { storageId: row.storageId, path: row.path },
    expectedSizeBytes: row.sizeBytes ?? 0,
    cm: await cmOf(deps, row.recordingId),
  };
}

/**
 * テロップの読み取りのジョブをtelop-ocrキューに積む。ジョブIDは録画とattemptで決まる。
 *
 * @param deps キュー
 * @param payload 積むペイロード
 */
async function addJob(deps: Deps, payload: TelopOcrPayload): Promise<void> {
  await deps.queues.telopOcr.add('telop-ocr', payload, {
    jobId: jobIds.telopOcr(payload.recordingId, payload.attempt),
  });
}

/**
 * テロップを受けるencoder（telopのキーがready）がいるかを調べる。
 *
 * @param deps Redis
 * @returns いれば`true`
 */
async function hasReadyEncoder(deps: Deps): Promise<boolean> {
  const statuses = await readTelopStatuses(deps.redis);
  return statuses.some((s) => s.status.state === 'ready');
}

/**
 * 文字起こしの待ち・実行中・あとへ戻したジョブが1つでもあるかを調べる（encoderの止める理由`transcribing`と同じ見方）。
 *
 * @param deps キュー
 * @returns 1つでもあれば`true`
 */
async function transcribeBusy(deps: Deps): Promise<boolean> {
  const counts = await deps.queues.transcribe.getJobCounts(
    'waiting',
    'prioritized',
    'active',
    'delayed',
  );
  return Object.values(counts).some((n) => n > 0);
}

/**
 * テロップを読む録画を積む。待っている録画の数は、Redisに置く（`redisKeys.telopsBacklog`）。
 *
 * @param deps coordinatorの依存
 * @returns 積んだ数（積み直しを含む）
 */
export async function enqueueTelops(deps: Deps): Promise<number> {
  const { db, log, redis } = deps;
  const settings = await readTelopSettings(db);
  if (!settings.enabled) {
    await redis.del(redisKeys.telopsBacklog);
    return 0;
  }
  const [waiting] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(recordingTelops)
    .where(eq(recordingTelops.status, 'queued'));
  let budget = TELOP_QUEUE_LIMIT - (waiting?.count ?? 0);
  const lostBefore = deps.now().getTime() - LOST_JOB_GRACE_MS;

  // 受けるencoderがいない、文字起こしが待っているときは、新しく積まない（待ちのジョブは動かさない）
  let canQueue: boolean | undefined;
  const mayQueue = async (): Promise<boolean> =>
    (canQueue ??= (await hasReadyEncoder(deps)) && !(await transcribeBusy(deps)));

  let backlog = 0;
  let queued = 0;
  for (const row of await listTelopCandidates(db)) {
    if (row.path === null || row.storageId === null) continue;
    if (!isTelopTarget(parseProgramGenres(row.genres), settings.genres)) continue;
    const media = { ...row, path: row.path, storageId: row.storageId };
    const status = row.trStatus;

    try {
      if (status === 'queued') {
        backlog += 1;
        // ジョブがキューから消えた待ち（キューを作り直した）を積み直す。BullMQは同じIDの二重投入を弾く
        const attempt = row.trAttempt ?? 0;
        if (
          (row.trUpdatedAt?.getTime() ?? 0) < lostBefore &&
          (await deps.queues.telopOcr.getJob(jobIds.telopOcr(row.recordingId, attempt))) ===
            undefined
        ) {
          await addJob(deps, await payloadOf(deps, media, attempt));
          queued += 1;
        }
        continue;
      }

      // 行がない録画は、候補の問い合わせが返したものがすべて対象。行がある録画は、積み直す条件に合うものだけ
      const redo =
        status !== null &&
        ((row.trMethodVersion ?? 0) < TELOP_METHOD_VERSION ||
          (status === 'failed' && row.trSourceMediaId !== row.id));
      if (status !== null && !redo) continue; // 同じ実体で失敗した録画は、自動では繰り返さない
      backlog += 1;

      if (row.cmPending || budget <= 0 || !(await mayQueue())) continue;

      if (status === null) {
        const [inserted] = await db
          .insert(recordingTelops)
          .values({
            recordingId: row.recordingId,
            status: 'queued',
            methodVersion: TELOP_METHOD_VERSION,
            sourceMediaId: row.id,
          })
          .onConflictDoNothing()
          .returning({ attempt: recordingTelops.attempt });
        if (inserted === undefined) continue;
        budget -= 1;
        queued += 1;
        await addJob(deps, await payloadOf(deps, media, inserted.attempt));
        continue;
      }

      const [reset] = await db
        .update(recordingTelops)
        .set({
          status: 'queued',
          attempt: (row.trAttempt ?? 0) + 1,
          methodVersion: TELOP_METHOD_VERSION,
          sourceMediaId: row.id,
          progressMs: 0,
          error: null,
        })
        .where(
          and(
            eq(recordingTelops.recordingId, row.recordingId),
            eq(recordingTelops.attempt, row.trAttempt ?? 0),
          ),
        )
        .returning({ attempt: recordingTelops.attempt });
      if (reset === undefined) continue;
      budget -= 1;
      queued += 1;
      await addJob(deps, await payloadOf(deps, media, reset.attempt));
    } catch (error) {
      // 行はqueuedのまま残るので、あとの突き合わせが積み直す
      log.error({ err: error, recordingId: row.recordingId }, 'テロップの読み取りを積めなかった');
    }
  }

  await redis
    .set(
      redisKeys.telopsBacklog,
      JSON.stringify({ count: backlog, at: deps.now().getTime() }),
      'EX',
      TELOPS_BACKLOG_TTL_SECONDS,
    )
    .catch((error: unknown) => {
      log.warn({ err: error }, 'テロップを読む録画の数を置けなかった');
    });
  if (queued > 0) log.info({ queued }, 'テロップを読む録画を積んだ');
  return queued;
}

/**
 * 待ちのジョブをキューから外す。
 *
 * @param deps キュー
 * @param recordingId 録画のID
 * @param attempt 読み取りの試行の番号
 */
async function removeQueuedJob(deps: Deps, recordingId: number, attempt: number): Promise<void> {
  const job = await deps.queues.telopOcr.getJob(jobIds.telopOcr(recordingId, attempt));
  // 動いているジョブは外せない（ロックされている）。結果は登録されずに捨てられる
  await job?.remove().catch(() => undefined);
}

/**
 * 片づける。オフなら待ちを取り下げる（待ちの行を消す。読み取り済みの行は残す）。選んだジャンルから外した録画は、待ちを取り下げ、
 * recording_telopsの行とテロップの行を消す（オンかオフかによらない）。
 *
 * @param deps coordinatorの依存
 * @returns 消した録画の数
 */
export async function sweepTelops(deps: Deps): Promise<number> {
  const { db, log } = deps;
  const settings = await readTelopSettings(db);

  if (!settings.enabled) {
    const waiting = await db
      .select({
        recordingId: recordingTelops.recordingId,
        attempt: recordingTelops.attempt,
        lineCount: recordingTelops.lineCount,
      })
      .from(recordingTelops)
      .where(eq(recordingTelops.status, 'queued'));
    for (const row of waiting) await removeQueuedJob(deps, row.recordingId, row.attempt);
    if (waiting.length > 0) {
      await db.transaction(async (tx) => {
        // 読み直しの待ち（前の結果の行がある）は、前の結果を残して「読み取り済み」に戻す。オンに戻したら、手順のバージョンを
        // 古いものにして、読み直す。前の結果がないものは行ごと消す
        const redo = waiting.filter((row) => row.lineCount > 0).map((row) => row.recordingId);
        const fresh = waiting.filter((row) => row.lineCount === 0).map((row) => row.recordingId);
        if (redo.length > 0) {
          await tx
            .update(recordingTelops)
            .set({ status: 'done', methodVersion: 0, progressMs: 0 })
            .where(inArray(recordingTelops.recordingId, redo));
        }
        if (fresh.length > 0) {
          await tx.delete(recordingTelops).where(inArray(recordingTelops.recordingId, fresh));
        }
      });
      log.info({ waiting: waiting.length }, 'テロップの読み取りがオフなので、待ちを取り下げた');
    }
  }

  const rows = await db
    .select({
      recordingId: recordingTelops.recordingId,
      status: recordingTelops.status,
      attempt: recordingTelops.attempt,
      genres: programs.genres,
    })
    .from(recordingTelops)
    .innerJoin(recordings, eq(recordings.id, recordingTelops.recordingId))
    .innerJoin(programs, eq(programs.id, recordings.programId));
  const stale = rows.filter(
    (row) => !isTelopTarget(parseProgramGenres(row.genres), settings.genres),
  );
  if (stale.length === 0) return 0;
  for (const row of stale) {
    if (row.status === 'queued') await removeQueuedJob(deps, row.recordingId, row.attempt);
  }
  const staleIds = stale.map((row) => row.recordingId);
  await db.transaction(async (tx) => {
    await tx
      .delete(captionLines)
      .where(and(inArray(captionLines.recordingId, staleIds), eq(captionLines.source, 'telop')));
    await tx.delete(recordingTelops).where(inArray(recordingTelops.recordingId, staleIds));
  });
  log.info({ removed: stale.length }, 'テロップを読むジャンルから外した番組のテロップを消した');
  return stale.length;
}

/**
 * 突き合わせのたびに呼ぶ：片づけてから積む。片づけの失敗はログに残して、積む処理は続ける。
 *
 * @param deps coordinatorの依存
 */
export async function syncTelops(deps: Deps): Promise<void> {
  await sweepTelops(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, 'テロップの片づけに失敗した');
  });
  await enqueueTelops(deps);
}

/**
 * 読んだ結果を登録する：その録画のテロップの行を消してから入れ直し、状態を更新する（1つのトランザクション）。
 * 行がない（ジャンルから外した、オフで待ちが消えた、再生できなくなって消えた）、attemptが違う（積み直された）、待ちでない
 * （登録済みの再送）結果は捨てる。何度届いても同じ結果になる。失敗は、前の結果の行を残す。
 * 字幕・音声の行には触らない。metricsのdurationMs（番組の長さ）を、あれば記録する。
 *
 * @param deps coordinatorの依存
 * @param payload `register-telop`のペイロード（読んだ結果）
 * @returns 登録したら`registered`、捨てたら`stale`
 */
export async function registerTelop(
  deps: Deps,
  payload: Extract<TelopRegistryPayload, { kind: 'register-telop' }>,
): Promise<'registered' | 'stale'> {
  const { db, log } = deps;
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(recordingTelops)
      .where(eq(recordingTelops.recordingId, payload.recordingId))
      .for('update');
    if (row?.attempt !== payload.attempt || row.status !== 'queued') return 'stale' as const;

    let lineCount = row.lineCount;
    if (payload.outcome !== 'failed') {
      await tx
        .delete(captionLines)
        .where(
          and(eq(captionLines.recordingId, payload.recordingId), eq(captionLines.source, 'telop')),
        );
      lineCount =
        payload.outcome === 'done'
          ? // OCRが中国の字体や旧字体で読んだ字を、日本の字にそろえる（docs/design/transcript-search.md §8.13）
            await insertLines(
              tx,
              payload.recordingId,
              payload.lines.map(([startMs, text]) => [startMs, foldTelopChars(text)] as const),
              'telop',
            )
          : 0;
    }
    await tx
      .update(recordingTelops)
      .set({
        status: payload.outcome,
        sourceMediaId: payload.mediaId,
        ...(payload.outcome === 'failed'
          ? {}
          : { originPts: payload.originPts, durationMs: numberOf(payload.metrics.durationMs) }),
        progressMs: 0,
        lineCount,
        error: payload.outcome === 'failed' ? (payload.error ?? null) : null,
      })
      .where(eq(recordingTelops.recordingId, payload.recordingId));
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
      'テロップの読み取りを登録した',
    );
  }
  return outcome;
}

/**
 * 譲ったときなどの進みを書く。待ちの行で、attemptが合うときだけ。進みは戻さない。
 *
 * @param deps DB
 * @param payload `telop-progress`のペイロード
 * @returns 書いたら`registered`、捨てたら`stale`
 */
export async function registerTelopProgress(
  deps: Deps,
  payload: Extract<TelopRegistryPayload, { kind: 'telop-progress' }>,
): Promise<'registered' | 'stale'> {
  const updated = await deps.db
    .update(recordingTelops)
    .set({ progressMs: sql`greatest(${recordingTelops.progressMs}, ${payload.progressMs})` })
    .where(
      and(
        eq(recordingTelops.recordingId, payload.recordingId),
        eq(recordingTelops.attempt, payload.attempt),
        eq(recordingTelops.status, 'queued'),
      ),
    )
    .returning({ recordingId: recordingTelops.recordingId });
  return updated.length > 0 ? 'registered' : 'stale';
}
