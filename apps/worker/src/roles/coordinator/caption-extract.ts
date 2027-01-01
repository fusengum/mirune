/**
 * 字幕の取り出しの投入・登録・片づけ。encoderはDBに書かないので、`recording_captions`と`caption_lines`を書くのはここだけである。
 *
 * - 投入（{@link enqueueCaptionExtracts}）：変換済み（ready）か、ファイルで残るDR（予約で録った番組、「残す」でコピーした番組）がある
 *   録画のうち、選んだジャンルの番組（`captions.genres`）で、行がまだない録画に、行（queued）を作って`caption-extract`キューに積む
 *   （ペイロードは`@mirune/shared/queue`の`captionExtractPayloadSchema`）。全録のリングだけにあるDRは読まない。
 *   変換済みのprobeに字幕のESがないと分かっている録画は、積まずにnoneの行だけを作る。放送が新しい順に、待ち（queued）が
 *   `CAPTION_QUEUE_LIMIT`になるまで積む。前の手順（`method_version`）で取り出した録画と、別の実体が使えるようになった失敗の録画は、
 *   attemptを進めて積み直す。ジョブがキューから消えた待ちの行も積み直す
 * - 片づけ（{@link sweepCaptionExtracts}）：選んだジャンルから外した録画の行（字幕も）を消し、待ちのジョブを取り下げる
 * - 登録（{@link registerCaptions}）：`registry`キューの`register-captions`で届いた結果を入れ直す。attemptが古い結果は捨てる。
 *   何度届いても同じ結果になる（冪等）
 *
 * ジョブを積む側はcoordinatorの突き合わせ（{@link syncCaptionExtracts}）。取り出しが失敗した場合は、行をfailedにして残し、
 * 別の実体が使えるようになったときに積み直す。
 *
 * @see docs/design/caption-search.md §2.2
 * @see docs/design/caption-search.md §2.6
 * @see docs/design/caption-search.md §3
 * @see docs/design/caption-search.md §8
 * @module
 */
import { type SQL, and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import {
  captionLines,
  channels,
  programMedia,
  programs,
  readCaptionGenres,
  recordingCaptions,
  recordingTelops,
  recordingTranscripts,
  recordings,
} from '@mirune/shared/db';
import {
  CAPTION_METHOD_VERSION,
  CAPTION_QUEUE_LIMIT,
  captionFromProbe,
  isAllCaptionGenres,
  isCaptionTarget,
  parseProgramGenres,
} from '@mirune/shared/domain';
import {
  CAPTION_MAX_TEXT_CHARS,
  type CaptionExtractPayload,
  type RegistryPayload,
  jobIds,
} from '@mirune/shared/queue';
import type { Deps } from './deps';

/** DBのトランザクション（`db.transaction`のコールバックに渡される値） */
export type Tx = Parameters<Parameters<Deps['db']['transaction']>[0]>[0];

/** ジョブがキューから消えた待ちの行を、積み直すまでの猶予（積んだばかりを二重に積まないため） */
const LOST_JOB_GRACE_MS = 10 * 60_000;
/** 1回のINSERTで入れる字幕の行の数（パラメーターの上限に収める） */
const INSERT_CHUNK = 2_000;

type CaptionRegistryPayload = Extract<RegistryPayload, { kind: 'register-captions' }>;

/**
 * registryのペイロードが字幕の登録（`register-captions`）かを判定する。
 *
 * @param payload - registryキューのペイロード
 * @returns 字幕の登録なら`true`
 */
export const isCaptionRegistryPayload = (
  payload: RegistryPayload,
): payload is CaptionRegistryPayload => payload.kind === 'register-captions';

/**
 * caption-extractのペイロードを組み立てる。
 *
 * @param recordingId - 録画のID
 * @param attempt - 取り出しの試行の番号
 * @param media - 読む実体（ID、保存先のパス、保存先のID、サイズ）。サイズが`null`なら0にする
 * @returns caption-extractのペイロード
 */
function payloadOf(
  recordingId: number,
  attempt: number,
  media: { id: number; path: string; storageId: number; sizeBytes: number | null },
): CaptionExtractPayload {
  return {
    recordingId,
    attempt,
    mediaId: media.id,
    file: { storageId: media.storageId, path: media.path },
    expectedSizeBytes: media.sizeBytes ?? 0,
  };
}

/**
 * caption-extractキューにジョブを積む。ジョブのIDは録画とattemptで決まるので、同じものは二重に積まれない。
 *
 * @param deps - coordinatorの依存
 * @param payload - 積むペイロード
 */
async function addJob(deps: Deps, payload: CaptionExtractPayload): Promise<void> {
  await deps.queues.captionExtract.add('caption-extract', payload, {
    jobId: jobIds.captionExtract(payload.recordingId, payload.attempt),
  });
}

/**
 * 字幕の取り出し待ちの候補になる、読めるファイルを持つ実体を探す。変換済みが先、なければファイルで残るDRで、録画ごとに1つ、
 * 放送が新しい順に並べる。
 *
 * @param deps - coordinatorの依存
 * @returns 録画ごとの実体と、その録画の字幕の行の状態（行がなければ`cap*`は`null`）
 */
async function readableMedia(deps: Deps) {
  const { db } = deps;
  const rows = await db
    .select({
      id: programMedia.id,
      recordingId: programMedia.recordingId,
      kind: programMedia.kind,
      path: programMedia.path,
      storageId: programMedia.storageId,
      sizeBytes: programMedia.sizeBytes,
      probe: programMedia.probe,
      genres: programs.genres,
      capRecordingId: recordingCaptions.recordingId,
      capStatus: recordingCaptions.status,
      capAttempt: recordingCaptions.attempt,
      capMethodVersion: recordingCaptions.methodVersion,
      capSourceMediaId: recordingCaptions.sourceMediaId,
      capUpdatedAt: recordingCaptions.updatedAt,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(recordingCaptions, eq(recordingCaptions.recordingId, programMedia.recordingId))
    .where(
      and(
        isNull(programMedia.deletedAt),
        isNotNull(programMedia.path),
        isNotNull(programMedia.storageId),
        or(
          and(eq(programMedia.kind, 'converted'), eq(programMedia.status, 'ready')),
          and(
            eq(programMedia.kind, 'broadcast'),
            inArray(programMedia.status, ['recorded', 'copied']),
          ),
        ),
        // 行がない、待ち、失敗、前の手順で取り出した録画のみ
        or(
          isNull(recordingCaptions.recordingId),
          eq(recordingCaptions.status, 'queued'),
          eq(recordingCaptions.status, 'failed'),
          lt(recordingCaptions.methodVersion, CAPTION_METHOD_VERSION),
        ),
      ),
    )
    .orderBy(
      desc(programs.startAt),
      desc(programs.id),
      sql`case when ${programMedia.kind} = 'converted' then 0 else 1 end`,
    );
  const seen = new Set<number>();
  return rows.filter((row) => {
    if (seen.has(row.recordingId)) return false;
    seen.add(row.recordingId);
    return true;
  });
}

/**
 * 字幕を取り出す録画を積む。
 *
 * @param deps - coordinatorの依存
 * @returns 積んだ録画の数
 */
export async function enqueueCaptionExtracts(deps: Deps): Promise<number> {
  const { db, log, queues } = deps;
  const selected = await readCaptionGenres(db);
  if (selected.length === 0) return 0;
  const [waiting] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(recordingCaptions)
    .where(eq(recordingCaptions.status, 'queued'));
  let budget = CAPTION_QUEUE_LIMIT - (waiting?.count ?? 0);
  const lostBefore = deps.now().getTime() - LOST_JOB_GRACE_MS;

  let queued = 0;
  for (const row of await readableMedia(deps)) {
    if (row.path === null || row.storageId === null) continue;
    if (!isCaptionTarget(parseProgramGenres(row.genres), selected)) continue;
    const media = {
      id: row.id,
      path: row.path,
      storageId: row.storageId,
      sizeBytes: row.sizeBytes,
    };
    // 左結合なので、行がなければ列はすべてnull
    const current =
      row.capRecordingId === null ||
      row.capStatus === null ||
      row.capAttempt === null ||
      row.capMethodVersion === null ||
      row.capUpdatedAt === null
        ? null
        : {
            status: row.capStatus,
            attempt: row.capAttempt,
            methodVersion: row.capMethodVersion,
            sourceMediaId: row.capSourceMediaId,
            updatedAt: row.capUpdatedAt,
          };

    try {
      if (current === null) {
        // 字幕のESがないと分かっている変換済みは、ジョブを積まずにnoneの行だけを作る
        if (row.kind === 'converted' && captionFromProbe(row.probe) === false) {
          await db
            .insert(recordingCaptions)
            .values({
              recordingId: row.recordingId,
              status: 'none',
              methodVersion: CAPTION_METHOD_VERSION,
              sourceMediaId: row.id,
            })
            .onConflictDoNothing();
          continue;
        }
        if (budget <= 0) continue;
        const [inserted] = await db
          .insert(recordingCaptions)
          .values({
            recordingId: row.recordingId,
            status: 'queued',
            methodVersion: CAPTION_METHOD_VERSION,
            sourceMediaId: row.id,
          })
          .onConflictDoNothing()
          .returning({ attempt: recordingCaptions.attempt });
        if (inserted === undefined) continue;
        budget -= 1;
        queued += 1;
        await addJob(deps, payloadOf(row.recordingId, inserted.attempt, media));
        continue;
      }

      if (current.status === 'queued') {
        // ジョブがキューから消えた待ち（キューを作り直した）を積み直す。BullMQは同じIDの二重投入を弾く
        const jobId = jobIds.captionExtract(row.recordingId, current.attempt);
        if (
          current.updatedAt.getTime() < lostBefore &&
          (await queues.captionExtract.getJob(jobId)) === undefined
        ) {
          await addJob(deps, payloadOf(row.recordingId, current.attempt, media));
          queued += 1;
        }
        continue;
      }

      // 前の手順で取り出した録画と、別の実体が使えるようになった失敗の録画は、積み直す
      const redo =
        current.methodVersion < CAPTION_METHOD_VERSION ||
        (current.status === 'failed' && current.sourceMediaId !== row.id);
      if (!redo || budget <= 0) continue;
      const [reset] = await db
        .update(recordingCaptions)
        .set({
          status: 'queued',
          attempt: current.attempt + 1,
          methodVersion: CAPTION_METHOD_VERSION,
          sourceMediaId: row.id,
          error: null,
        })
        .where(
          and(
            eq(recordingCaptions.recordingId, row.recordingId),
            eq(recordingCaptions.attempt, current.attempt),
          ),
        )
        .returning({ attempt: recordingCaptions.attempt });
      if (reset === undefined) continue;
      budget -= 1;
      queued += 1;
      await addJob(deps, payloadOf(row.recordingId, reset.attempt, media));
    } catch (error) {
      // 行はqueuedのまま残るので、あとの突き合わせが積み直す
      log.error({ err: error, recordingId: row.recordingId }, '字幕の取り出しを積めなかった');
    }
  }
  if (queued > 0) log.info({ queued }, '字幕を取り出す録画を積んだ');
  return queued;
}

/**
 * 選んだジャンルから外した録画の字幕（`recording_captions`の行と、`source = 'caption'`の行）を消す。音声の行は残す。
 * 待ちのジョブは取り下げる。
 * 動いているジョブは取り下げられないが、行がないので、結果は登録されずに捨てられる。
 *
 * @param deps - coordinatorの依存
 * @returns 消した録画の数
 */
export async function sweepCaptionExtracts(deps: Deps): Promise<number> {
  const { db, log, queues } = deps;
  const selected = await readCaptionGenres(db);
  // すべてのジャンルを選んでいれば、どの番組も対象
  if (isAllCaptionGenres(selected)) return 0;
  const rows = await db
    .select({
      recordingId: recordingCaptions.recordingId,
      status: recordingCaptions.status,
      attempt: recordingCaptions.attempt,
      genres: programs.genres,
    })
    .from(recordingCaptions)
    .innerJoin(recordings, eq(recordings.id, recordingCaptions.recordingId))
    .innerJoin(programs, eq(programs.id, recordings.programId));
  const stale = rows.filter((row) => !isCaptionTarget(parseProgramGenres(row.genres), selected));
  for (const row of stale) {
    if (row.status !== 'queued') continue;
    const job = await queues.captionExtract.getJob(
      jobIds.captionExtract(row.recordingId, row.attempt),
    );
    // 動いているジョブは外せない（ロックされている）。結果は登録されずに捨てられる
    await job?.remove().catch(() => undefined);
  }
  if (stale.length === 0) return 0;
  const staleIds = stale.map((row) => row.recordingId);
  await db.transaction(async (tx) => {
    await tx
      .delete(captionLines)
      .where(and(inArray(captionLines.recordingId, staleIds), eq(captionLines.source, 'caption')));
    await tx.delete(recordingCaptions).where(inArray(recordingCaptions.recordingId, staleIds));
  });
  log.info({ removed: stale.length }, '字幕を取り出すジャンルから外した番組の字幕を消した');
  return stale.length;
}

/**
 * 突き合わせのたびに呼ぶ。片づけてから積む。片づけの失敗は記録するだけで、積むのは続ける。
 *
 * @param deps - coordinatorの依存
 */
export async function syncCaptionExtracts(deps: Deps): Promise<void> {
  await sweepCaptionExtracts(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '字幕の片づけに失敗した');
  });
  await enqueueCaptionExtracts(deps);
}

/**
 * 再生できる実体（変換済みはreadyで消えていない、DRはファイルで残る）が1つもない録画の字幕・文字起こし・テロップを消す。
 * `recording_captions`・`recording_transcripts`・`recording_telops`の行と、その録画の`caption_lines`をすべて消す
 * （`caption_lines`は録画の行にcascadeで付くので、字幕の行を消しても一緒には消えない）。
 * 自動削除の維持の時刻の最後に呼ぶ。
 *
 * @param deps - DBとログ
 * @returns 消した録画の数
 * @see docs/design/caption-search.md §8
 * @see docs/design/transcript-search.md §7.4
 * @see docs/design/transcript-search.md §8.5
 */
export async function sweepUnplayableCaptions(deps: Pick<Deps, 'db' | 'log'>): Promise<number> {
  const { db, log } = deps;
  const noPlayable = (recordingId: SQL) => sql`not exists (
        select 1 from ${programMedia}
        where ${programMedia.recordingId} = ${recordingId}
          and ${programMedia.deletedAt} is null
          and (
            (${programMedia.kind} = 'converted' and ${programMedia.status} = 'ready')
            or (${programMedia.kind} = 'broadcast' and ${programMedia.status} in ('available', 'copied', 'detached', 'recorded'))
          )
      )`;
  const removed = await db.transaction(async (tx) => {
    const captions = await tx
      .delete(recordingCaptions)
      .where(noPlayable(sql`${recordingCaptions.recordingId}`))
      .returning({ recordingId: recordingCaptions.recordingId });
    const transcripts = await tx
      .delete(recordingTranscripts)
      .where(noPlayable(sql`${recordingTranscripts.recordingId}`))
      .returning({ recordingId: recordingTranscripts.recordingId });
    const telops = await tx
      .delete(recordingTelops)
      .where(noPlayable(sql`${recordingTelops.recordingId}`))
      .returning({ recordingId: recordingTelops.recordingId });
    const ids = [
      ...new Set([...captions, ...transcripts, ...telops].map((row) => row.recordingId)),
    ];
    if (ids.length > 0) await tx.delete(captionLines).where(inArray(captionLines.recordingId, ids));
    return ids;
  });
  if (removed.length > 0) log.info({ removed: removed.length }, '再生できない録画の字幕を消した');
  return removed.length;
}

/**
 * 字幕の文を入れられる形にする。NULは入れられないので除き、前後の空白を除いて、長すぎるものは切る。
 *
 * @param text - 取り出した字幕の文
 * @returns 整えた文
 */
function cleanText(text: string): string {
  return text.replaceAll('\0', '').trim().slice(0, CAPTION_MAX_TEXT_CHARS);
}

/**
 * 字幕・音声・テロップの行を`caption_lines`に入れる。空になった文は入れない。パラメーターの上限に収まるよう分けて入れる。
 *
 * @param tx - 呼び出し側のトランザクション
 * @param recordingId - 録画のID
 * @param lines - 行（開始位置のミリ秒と文の組）
 * @param source - 行の出どころ。既定は字幕（`caption`）
 * @returns 入れた行の数
 */
export async function insertLines(
  tx: Tx,
  recordingId: number,
  lines: readonly (readonly [number, string])[],
  source: 'caption' | 'audio' | 'telop' = 'caption',
): Promise<number> {
  const values = lines.flatMap(([startMs, text]) => {
    const cleaned = cleanText(text);
    return cleaned === '' ? [] : [{ recordingId, startMs, text: cleaned, source }];
  });
  for (let i = 0; i < values.length; i += INSERT_CHUNK) {
    await tx.insert(captionLines).values(values.slice(i, i + INSERT_CHUNK));
  }
  return values.length;
}

/**
 * 番組の字幕ありを、取り出した字幕の行で決め直す（その番組のどれかの録画で1行以上取り出せたらあり）。
 * 字幕の流れがあっても中身が空の局があるので、変換した映像の字幕の流れだけでは決めない。
 *
 * @param tx - 呼び出し側のトランザクション
 * @param recordingId - 録画のID
 */
async function refreshProgramCaption(tx: Tx, recordingId: number): Promise<void> {
  await tx.execute(sql`
    update programs set has_caption = exists (
      select 1 from recordings r
      join recording_captions rc on rc.recording_id = r.id
      where r.program_id = programs.id and rc.status = 'done' and rc.line_count > 0
    )
    where id = (select program_id from recordings where id = ${recordingId})
  `);
}

/**
 * 取り出した字幕を登録する。その録画の行を消してから入れ直し、状態を更新する（1つのトランザクション）。
 * 行がない（ジャンルから外した、再生できなくなって消えた）、attemptが違う（積み直された）、待ちでない（登録済みの再送）
 * 結果は捨てる。何度届いても同じ結果になる。
 *
 * @param deps - coordinatorの依存
 * @param payload - registryの`register-captions`のペイロード
 * @returns 登録したら`registered`、捨てたら`stale`
 */
export async function registerCaptions(
  deps: Deps,
  payload: CaptionRegistryPayload,
): Promise<'registered' | 'stale'> {
  const { db, log } = deps;
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(recordingCaptions)
      .where(eq(recordingCaptions.recordingId, payload.recordingId))
      .for('update');
    if (row?.attempt !== payload.attempt || row.status !== 'queued') {
      return 'stale' as const;
    }
    // 失敗は、前の結果の字幕を残す（前の手順で取り出した録画を、失敗で空にしない）
    let lineCount = row.lineCount;
    if (payload.outcome !== 'failed') {
      // 音声の行（source = 'audio'）は残す（caption_linesは字幕と音声の行が同じ表にある）
      await tx
        .delete(captionLines)
        .where(
          and(
            eq(captionLines.recordingId, payload.recordingId),
            eq(captionLines.source, 'caption'),
          ),
        );
      lineCount =
        payload.outcome === 'done' ? await insertLines(tx, payload.recordingId, payload.lines) : 0;
    }
    await tx
      .update(recordingCaptions)
      .set({
        status: payload.outcome,
        sourceMediaId: payload.mediaId,
        originPts: payload.originPts,
        lineCount,
        error: payload.outcome === 'failed' ? (payload.error ?? null) : null,
      })
      .where(eq(recordingCaptions.recordingId, payload.recordingId));
    if (payload.outcome !== 'failed') await refreshProgramCaption(tx, payload.recordingId);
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
      '字幕を登録した',
    );
  }
  return outcome;
}
