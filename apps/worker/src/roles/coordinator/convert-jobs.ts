/**
 * 変換のジョブをキューに積み、キューとDBを合わせる。
 *
 * - キュー：`convert`（通常）、`convert-urgent`（上書き間近・保存済み）、`convert-ring`（全録から外した局のリングを直接読む変換。
 *   リングが見えるencoderだけが取る）。ペイロードは`@mirune/shared/queue`の`convertPayloadSchema`
 * - ジョブを積む側：coordinator（番組の終わりのイベント、突き合わせ、設定の変更のあと）。ペイロードはDBの行だけから決まるので、
 *   再投入しても同じになる。ジョブのIDは`jobIds.convert(mediaId)`で、同じIDはBullMQが弾く（冪等）
 * - 再試行・失敗：再試行はencoder側のBullMQの設定による。取り残された変換中の行は{@link requeueOrphanedConversions}、
 *   全録から外した局の失敗は{@link requeueDetachedFailures}で待ちに戻す。取り消した変換のジョブは{@link cancelStaleConverts}で片づける
 *
 * @see docs/design/skeleton.md §4.2
 * @see docs/design/retention.md §7.6
 * @module
 */
import { relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Queue } from 'bullmq';
import { type SQL, and, asc, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  channels,
  cmLogos,
  encodeProfiles,
  jobs,
  keeps,
  programMedia,
  programs,
  readCmGenres,
  readSetting,
  recordings,
  storages,
} from '@mirune/shared/db';
import {
  channelDirLabel,
  computeDetachedPriority,
  computePriority,
  decideConversion,
  isGpuInputReadFailure,
  isRecordGoneFailure,
  isCmDetectionTarget,
  isUrgentPriority,
  parseProgramGenres,
  jstYearMonthPath,
  resolveRetentionDays,
} from '@mirune/shared/domain';
import {
  type ConvertFileSource,
  type ConvertPayload,
  convertPayloadSchema,
  jobIds,
  profileSnapshotSchema,
  queueNames,
  redisKeys,
} from '@mirune/shared/queue';
import { DAY_MS, type Deps } from './deps';
import { loadEnabledRules, programGenres } from './rules';

/** 変換を止めるシグナル（Redisのキー）を残す時間（秒）。encoderは数秒おきに見るので、十分に長ければよい */
const CANCEL_SIGNAL_TTL_SECONDS = 3600;

/** 最終失敗のジョブを、積み直しのために取り除いてよくなるまでの時間（ミリ秒） */
const STALE_FAILED_JOB_MS = 30_000;

/**
 * 変換済みのファイルの、保存先の下の相対パスを作る。記録ごとに別のファイルにする。
 * 予約で録ったDRの変換済みは、記録IDの代わりに`r<予約のID>`にする（全録の記録と混ざらない）。
 *
 * @param channelLabel - 局のディレクトリ名
 * @param recordedFrom - 録画の開始時刻
 * @param programId - 番組のID
 * @param recordKey - 記録のIDか、`r<予約のID>`
 * @returns `<局>/<yyyy>/<mm>/<番組ID>-<記録ID>.ts`の形のパス
 * @example
 * targetRelPath('NHK', new Date('2026-12-01T00:00:00+09:00'), 10, 3); // 'NHK/2026/12/10-3.ts'
 */
export function targetRelPath(
  channelLabel: string,
  recordedFrom: Date,
  programId: number,
  recordKey: number | string,
): string {
  return `${channelLabel}/${jstYearMonthPath(recordedFrom)}/${programId}-${recordKey}.ts`;
}

/** ディレクトリ名に使えない文字を落とした局の名前（予約の録画先と同じ決め方。sharedの`channelDirLabel`） */
export const channelLabel = channelDirLabel;

/** 同じ録画のDRの行を結ぶための別名 */
const broadcast = alias(programMedia, 'broadcast');
/** DRの行の保存先を結ぶための別名 */
const broadcastStorage = alias(storages, 'broadcast_storage');

/**
 * 変換済みの行を、番組・局・録画・DR・保存先とともに読む。
 *
 * @param deps - coordinatorの依存
 * @param condition - 絞り込みの条件
 * @returns 変換済みの行の文脈
 */
async function loadConverted(deps: Deps, condition: SQL | undefined) {
  return (
    deps.db
      .select({
        media: programMedia,
        /** 録画の1回分（全録の記録のID、予約のID） */
        recording: recordings,
        broadcast,
        /** 予約で録ったDR（元がファイル）の保存先。全録の記録では`null` */
        broadcastStorage,
        program: programs,
        channel: channels,
        storage: storages,
        kept: keeps.programId,
      })
      .from(programMedia)
      .innerJoin(programs, eq(programMedia.programId, programs.id))
      .innerJoin(channels, eq(programs.channelId, channels.id))
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      // 同じ録画のDR（全録の記録も、予約で録ったDRも録画のIDで結ぶ。docs/design/program-identity.md §4.2）
      .leftJoin(
        broadcast,
        and(eq(broadcast.kind, 'broadcast'), eq(broadcast.recordingId, programMedia.recordingId)),
      )
      .leftJoin(broadcastStorage, eq(broadcast.storageId, broadcastStorage.id))
      .leftJoin(storages, eq(programMedia.storageId, storages.id))
      .leftJoin(keeps, eq(keeps.programId, programs.id))
      .where(and(eq(programMedia.kind, 'converted'), condition))
  );
}

/** 変換済みの行と、その番組・局・録画・DR・保存先 */
export type ConvertContext = Awaited<ReturnType<typeof loadConverted>>[number];

/**
 * 変換済みの行の文脈を、メディアのIDで1件読む。
 *
 * @param deps - coordinatorの依存
 * @param mediaId - 変換済みの`program_media`のID
 * @returns 文脈。なければ`null`
 */
export const loadConvertContext = async (deps: Deps, mediaId: number) =>
  (await loadConverted(deps, eq(programMedia.id, mediaId)))[0] ?? null;

/**
 * 変換の元が、全録から外した局のリング（放送画質が`detached`）かを判定する。mirakcはもう知らない記録なので、
 * `convert-ring`キュー（リングが見えるencoderだけが取る）で、リングを直接読んで変換する。
 *
 * @param ctx - 変換済みの行の文脈
 * @returns リングが元なら`true`
 * @see docs/design/retention.md §7.6
 */
export function isRingSource(ctx: ConvertContext): boolean {
  const { recording, broadcast: source } = ctx;
  return (
    source?.status === 'detached' &&
    source.path !== null &&
    source.dataPath !== null &&
    recording.mirakcRecorder !== null &&
    recording.mirakcRecordId !== null
  );
}

/**
 * 変換ジョブのペイロードを組み立てる。DBの行だけから決まるので、再投入しても同じになる。
 *
 * @param ctx - 変換済みの行の文脈
 * @param mirakcABaseUrl - encoderから見たmirakc AのURL
 * @param inputReadFailed - 前の変換がNVDECでの元の映像の読み取りで止まって失敗したか（`jobs.error`から決める。{@link enqueueConvert}が渡す）
 * @param keepSourceForCm - CMの位置を調べるために録画データを残す設定。残さないなら`undefined`
 * @param keepDataBroadcast - データ放送を残すか
 * @returns 検証済みのペイロード
 * @throws 変換の行が不完全なとき（保存先・画質・録画の開始がない、または元がない）、またはペイロードが不正なとき
 */
export function buildConvertPayload(
  ctx: ConvertContext,
  mirakcABaseUrl: string,
  inputReadFailed = false,
  keepSourceForCm?: ConvertPayload['keepSourceForCm'],
  keepDataBroadcast = true,
): ConvertPayload {
  const { media, recording, broadcast: source, program, channel, storage } = ctx;
  if (storage === null || media.quality === null || media.recordedFrom === null) {
    throw new Error(`変換の行が不完全: media ${media.id}`);
  }
  const label = channelLabel(channel.name);
  // 変換の元：全録の記録（recorder・記録ID）か、予約で録ったDRのファイル（docs/design/reservation.md §3.4）
  let origin: Pick<ConvertPayload, 'recorder' | 'recordId' | 'source'>;
  let recordKey: number | string;
  let archiveCopy: ConvertFileSource | undefined;
  if (recording.mirakcRecorder !== null && recording.mirakcRecordId !== null) {
    origin = { recorder: recording.mirakcRecorder, recordId: recording.mirakcRecordId };
    // 全録から外した局のリング：records APIは使えないので、リングのファイルを元にする
    if (source !== null && isRingSource(ctx) && source.path !== null && source.dataPath !== null) {
      origin = {
        ...origin,
        source: {
          kind: 'ring',
          tsFile: source.path,
          dataFile: source.dataPath,
          recordId: recording.mirakcRecordId,
          expectedSizeBytes: source.sizeBytes ?? 0,
        },
      };
    }
    recordKey = recording.mirakcRecordId;
    // 「残す」でコピーしたDR：全録の記録が使えなくなったとき（上書き済み）の元。コピーがそろっているときだけ付ける
    if (
      source !== null &&
      source.status === 'copied' &&
      source.deletedAt === null &&
      source.path !== null &&
      source.storageId !== null &&
      (source.sizeBytes ?? 0) > 0 &&
      ctx.broadcastStorage !== null
    ) {
      archiveCopy = {
        kind: 'file',
        storageId: source.storageId,
        storagePath: ctx.broadcastStorage.path,
        relPath: relative(ctx.broadcastStorage.path, source.path),
        expectedSizeBytes: source.sizeBytes ?? 0,
      };
    }
  } else if (
    recording.reservationId !== null &&
    source?.path != null &&
    source.storageId !== null &&
    ctx.broadcastStorage !== null
  ) {
    origin = {
      source: {
        kind: 'file',
        storageId: source.storageId,
        storagePath: ctx.broadcastStorage.path,
        relPath: relative(ctx.broadcastStorage.path, source.path),
        expectedSizeBytes: source.sizeBytes ?? 0,
      },
    };
    recordKey = `r${recording.reservationId}`;
  } else {
    throw new Error(`変換の行が不完全（元がない）: media ${media.id}`);
  }
  const overwriteAt =
    source?.status === 'detached'
      ? (source.expiresAt ?? null)
      : (source?.estimatedOverwriteAt ?? null);
  return convertPayloadSchema.parse({
    mediaId: media.id,
    programId: program.id,
    recordingId: media.recordingId,
    ...origin,
    ...(archiveCopy === undefined ? {} : { archiveCopy }),
    mirakcABaseUrl,
    // 元のリングが上書き（外した局は削除）される見込み。残したコピーがあるときは、コピーから読むので不要
    ...(archiveCopy === undefined && overwriteAt !== null
      ? { overwriteAtMs: overwriteAt.getTime() }
      : {}),
    expectedSizeBytes: source?.sizeBytes ?? 0,
    expectedDurationMs: source?.durationMs ?? media.durationMs ?? 0,
    profileSnapshot: profileSnapshotSchema.parse(media.profileSnapshot),
    quality: media.quality,
    targetStorage: { id: storage.id, path: storage.path },
    targetRelPath: targetRelPath(label, media.recordedFrom, program.id, recordKey),
    channelLabel: label,
    attempt: 0,
    ...(inputReadFailed ? { inputReadFailed } : {}),
    ...(keepDataBroadcast ? {} : { keepDataBroadcast }),
    // 元がファイル（予約で録ったDR）のときは、CMの位置を調べるための録画データを残さない（検出は全録の記録のキーで
    // 結びつく）。全録から外した局のリングからの変換は、全録の記録と同じキーなので残す（cm-detection.md §4.24）
    ...(keepSourceForCm === undefined || origin.source?.kind === 'file' ? {} : { keepSourceForCm }),
    // 乱れは番組の放送時間の中だけ数える（休止明けの番組の記録には、休止中のデータが入っている）
    errorWindow: {
      fromMs: program.startAt.getTime() - media.recordedFrom.getTime(),
      toMs: program.endAt.getTime() - media.recordedFrom.getTime(),
    },
  });
}

/**
 * 変換でコピーした録画データを、同じ番組のCMの位置を調べるために残すかを決める。局に使用中のロゴがあり、
 * 番組ごとの検出の対象（通販の番組でなく、CM解析するジャンルに当たる）なら残す
 * （検出の対象は変換と同じ`decideConversion`で決まるので、変換する番組は対象）。
 * `minFreePercent`は自動削除のしきい値（作業領域が保存先と同じ場所にあっても、自動削除を早めないため）。
 *
 * @param deps - DB
 * @param ctx - 変換済みの行の文脈
 * @returns 残すなら設定。残さないなら`undefined`
 * @see docs/design/cm-detection.md §4.22
 */
export async function cmSourceWanted(
  deps: Pick<Deps, 'db'>,
  ctx: ConvertContext,
): Promise<ConvertPayload['keepSourceForCm']> {
  // 解析しない番組（通販の番組、CM解析するジャンルから外した番組、CMを調べない局の番組。docs/design/cm-detection.md §4.20、§4.23）の録画データは残さない
  if (!ctx.channel.cmDetection) return undefined;
  if (!isCmDetectionTarget(parseProgramGenres(ctx.program.genres), await readCmGenres(deps.db))) {
    return undefined;
  }
  const [logo] = await deps.db
    .select({ id: cmLogos.id })
    .from(cmLogos)
    .where(
      and(
        eq(cmLogos.channelId, ctx.channel.id),
        eq(cmLogos.status, 'active'),
        isNotNull(cmLogos.lgdSha256),
      ),
    )
    .limit(1);
  if (logo === undefined) return undefined;
  const threshold = await readSetting(deps.db, 'storage.free_threshold_percent').catch(() => 5);
  return { minFreePercent: threshold };
}

/**
 * 変換の優先度を求める。
 *
 * @param ctx - 変換済みの行の文脈
 * @param now - 現在時刻
 * @returns 優先度
 */
function priorityOf(ctx: ConvertContext, now: Date): number {
  // 外した局の録画は、リングを削除する時期までの残りで並べる（期限が近いものが先）
  if (isRingSource(ctx)) {
    return computeDetachedPriority({
      kept: ctx.kept !== null,
      expiresAt: ctx.broadcast?.expiresAt ?? null,
      now,
    });
  }
  return computePriority({
    kept: ctx.kept !== null,
    estimatedOverwriteAt: ctx.broadcast?.estimatedOverwriteAt ?? null,
    recordedTo: ctx.media.recordedTo,
    now,
  });
}

/**
 * 変換のジョブを`convert`・`convert-urgent`・`convert-ring`のどれかに投入する。同じIDが既にあればBullMQが弾く。
 * `jobs`の行（履歴）は、イベントを受けて更新できるよう、投入より先に作る。
 *
 * @param deps - coordinatorの依存
 * @param ctx - 変換済みの行の文脈
 * @returns ジョブの優先度
 */
export async function enqueueConvert(deps: Deps, ctx: ConvertContext): Promise<number> {
  const priority = priorityOf(ctx, deps.now());
  const ring = isRingSource(ctx);
  const urgent = ring || isUrgentPriority(priority);
  const queue = ring
    ? deps.queues.convertRing
    : urgent
      ? deps.queues.convertUrgent
      : deps.queues.convert;
  const queueName = ring
    ? queueNames.convertRing
    : urgent
      ? queueNames.convertUrgent
      : queueNames.convert;
  const [open] = await deps.db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.mediaId, ctx.media.id),
        eq(jobs.kind, 'convert'),
        inArray(jobs.state, ['queued', 'active']),
      ),
    );
  // 前の変換の失敗が元の映像の読み取りなら、積み直した最初の試行からCPU（avsw）で読む（新しいjobsの行を作る前に読む）
  const [last] = await deps.db
    .select({ error: jobs.error })
    .from(jobs)
    .where(and(eq(jobs.mediaId, ctx.media.id), eq(jobs.kind, 'convert')))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  const inputReadFailed = isGpuInputReadFailure(last?.error);
  // 取り消したあとの積み直し（「変換を始める」）：前に出した止めるシグナルは、もう効かせない
  await deps.redis.del(redisKeys.convertCancel(ctx.media.id));
  if (open === undefined) {
    await deps.db.insert(jobs).values({
      kind: 'convert',
      programId: ctx.program.id,
      mediaId: ctx.media.id,
      queue: queueName,
      bullmqJobId: jobIds.convert(ctx.media.id),
      priority,
    });
  }
  const keepSourceForCm = await cmSourceWanted(deps, ctx).catch(() => undefined);
  // 読めなければ残す
  const keepDataBroadcast = await readSetting(deps.db, 'convert.keep_data_broadcast').catch(
    () => true,
  );
  await queue.add(
    'convert',
    buildConvertPayload(
      ctx,
      deps.mirakcABaseUrl,
      inputReadFailed,
      keepSourceForCm,
      keepDataBroadcast,
    ),
    {
      jobId: jobIds.convert(ctx.media.id),
      ...(priority > 0 ? { priority } : {}),
    },
  );
  return priority;
}

/**
 * 最終失敗のジョブが、取り除いてよいほど前に失敗したかを判定する。
 * `getJob`で読んだ時点では実行中だったジョブが、その後に最終失敗になることがある（そのとき手元の`finishedOn`はまだない）。
 * 失敗したばかりのジョブを取り除いて積み直すと、試行回数が戻って再試行の上限を超えて走るので、失敗を確かめてから読み直す。
 *
 * @param deps - coordinatorの依存
 * @param queue - ジョブのあるキュー
 * @param id - ジョブのID
 * @returns 失敗してから十分に経っていれば`true`
 */
export async function isStaleFailed(
  deps: Deps,
  queue: Queue<ConvertPayload>,
  id: string,
): Promise<boolean> {
  const finishedOn = (await queue.getJob(id))?.finishedOn;
  return finishedOn !== undefined && deps.now().getTime() - finishedOn > STALE_FAILED_JOB_MS;
}

/**
 * 待ちの変換（`status = queued`）とキューを合わせる。
 *
 * - ジョブがなければ（Redisを失った、投入の途中で落ちた）入れ直す
 * - 優先度を計算し直し、変わっていれば変える。上書き間近か保存済みになったら`convert-urgent`へ移す
 *
 * 実行中（active）のジョブには触らない。
 *
 * @param deps - coordinatorの依存
 * @returns 積み直した数と、優先度を変えた数
 * @see docs/design/skeleton.md §4.2
 */
export async function syncQueuedJobs(
  deps: Deps,
): Promise<{ enqueued: number; reprioritized: number }> {
  const rows = await loadConverted(deps, eq(programMedia.status, 'queued'));
  const result = { enqueued: 0, reprioritized: 0 };
  const now = deps.now();

  for (const ctx of rows) {
    // 1件の失敗（取り除く間に動き出した、など）で残りの行を合わせ損ねないよう、行ごとに受け止める
    try {
      if (isRingSource(ctx)) {
        const synced = await syncRingJob(deps, ctx, now);
        result.enqueued += synced.enqueued;
        result.reprioritized += synced.reprioritized;
        continue;
      }
      const id = jobIds.convert(ctx.media.id);
      let inNormal = await deps.queues.convert.getJob(id);
      let inUrgent = await deps.queues.convertUrgent.getJob(id);
      // 行が待ち（queued）に戻っているのに、前の最終失敗のジョブが同じIDで残っている（失敗の履歴は24時間残る）と、
      // 積み直しが弾かれる。画面の「変換をやり直す」が行を待ちに戻したときの積み直しのために、失敗のジョブを取り除く。
      // 失敗の直後は、jobs-mirrorが行をfailedにするまでの間（数秒）に当たらないよう、少し置いてから取り除く
      for (const [queued, queue] of [
        [inNormal, deps.queues.convert],
        [inUrgent, deps.queues.convertUrgent],
      ] as const) {
        if (queued === undefined) continue;
        const state = await queued.getState();
        // 完了したジョブが残っているのに行が待ちなのは、取り消した変換（encoderは取り消しを完了として返す）を積み直すとき
        if (
          state === 'completed' ||
          (state === 'failed' && (await isStaleFailed(deps, queue, id)))
        ) {
          await queued.remove();
          if (queued === inNormal) inNormal = undefined;
          else inUrgent = undefined;
        }
      }
      const job = inUrgent ?? inNormal;
      if (job === undefined) {
        await enqueueConvert(deps, ctx);
        result.enqueued += 1;
        continue;
      }
      if ((await job.getState()) === 'active') continue;

      const priority = priorityOf(ctx, now);
      if (isUrgentPriority(priority) && inUrgent === undefined && inNormal !== undefined) {
        await inNormal.remove();
        await enqueueConvert(deps, ctx);
        result.reprioritized += 1;
      } else if ((job.opts.priority ?? 0) !== priority && priority > 0) {
        await job.changePriority({ priority });
        result.reprioritized += 1;
      } else {
        continue;
      }
      await deps.db
        .update(jobs)
        .set({ priority, queue: isUrgentPriority(priority) ? 'convert-urgent' : 'convert' })
        .where(and(eq(jobs.mediaId, ctx.media.id), eq(jobs.state, 'queued')));
    } catch (error) {
      deps.log.warn(
        { err: error, mediaId: ctx.media.id },
        '待ちの変換をキューと合わせられなかった（次の突き合わせでやり直す）',
      );
    }
  }
  return result;
}

/** 変換中の行に、生きているジョブがない状態がこれだけ続いたら、待ちに戻す時間（ミリ秒）。突き合わせの間隔（5分）をまたぐ長さ */
export const ORPHANED_CONVERT_GRACE_MS = 3 * 60_000;

/** 生きているとみなすBullMQのジョブの状態（終わった・失敗したものは含めない） */
const LIVE_JOB_STATES = new Set([
  'waiting',
  'active',
  'delayed',
  'prioritized',
  'waiting-children',
]);

/** 生きているジョブのない変換中の行を、最初に見た時刻（行のID → ミリ秒）。coordinatorのプロセスの中だけで持つ */
const orphanedSince = new Map<number, number>();

/** ジョブをIDで引けるキュー */
interface JobLookup {
  getJob(id: string): Promise<{ getState(): Promise<string> } | undefined>;
}

/**
 * 生きているジョブがあるかを調べる。
 *
 * @param queues - 探すキュー
 * @param id - ジョブのID
 * @returns どれかのキューに生きているジョブがあれば`true`
 */
async function hasLiveJob(queues: JobLookup[], id: string): Promise<boolean> {
  for (const queue of queues) {
    const job = await queue.getJob(id);
    if (job === undefined) continue;
    if (LIVE_JOB_STATES.has(await job.getState())) return true;
  }
  return false;
}

/**
 * 変換中（extracting / encoding / verifying）の行なのに、生きているジョブ（変換の待ち・実行中・再試行待ち、登録の待ち）が
 * ない状態が{@link ORPHANED_CONVERT_GRACE_MS}続いたら、待ち（queued）に戻す。
 * 変換の状態はBullMQのジョブ、`jobs`、`program_media.status`の3か所にあり、行は`jobs-mirror`が出来事を聞けたときだけ進む。
 * coordinatorが止まっている間に最後の失敗が起きた、Redisの中身を失った、登録が3回とも失敗した、のどれかで行は取り残される。
 * 積み直しは、このあとの{@link syncQueuedJobs}が行う。変換が終わってから登録のジョブを積むまでの一瞬に当たらないよう、
 * 「ない」を続けて見た時間で決める（プロセスを起こし直したら数え直し）。
 *
 * @param deps - coordinatorの依存
 * @param graceMs - 「ない」を続けて見る時間（ミリ秒）
 * @returns 待ちに戻した行の数
 */
export async function requeueOrphanedConversions(
  deps: Deps,
  graceMs: number = ORPHANED_CONVERT_GRACE_MS,
): Promise<number> {
  const inProgress = ['extracting', 'encoding', 'verifying'] as const;
  const rows = await deps.db
    .select({ id: programMedia.id, programId: programMedia.programId })
    .from(programMedia)
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        inArray(programMedia.status, inProgress),
        isNull(programMedia.deletedAt),
      ),
    );
  const nowMs = deps.now().getTime();
  const present = new Set(rows.map((row) => row.id));
  for (const id of orphanedSince.keys()) if (!present.has(id)) orphanedSince.delete(id);

  const convertQueues = [deps.queues.convert, deps.queues.convertUrgent, deps.queues.convertRing];
  let requeued = 0;
  for (const row of rows) {
    const alive =
      (await hasLiveJob(convertQueues, jobIds.convert(row.id))) ||
      (await hasLiveJob([deps.queues.registry], jobIds.registry(row.id)));
    if (alive) {
      orphanedSince.delete(row.id);
      continue;
    }
    const since = orphanedSince.get(row.id) ?? nowMs;
    orphanedSince.set(row.id, since);
    if (nowMs - since < graceMs) continue;

    const [updated] = await deps.db
      .update(programMedia)
      .set({ status: 'queued' })
      .where(and(eq(programMedia.id, row.id), inArray(programMedia.status, inProgress)))
      .returning({ id: programMedia.id });
    orphanedSince.delete(row.id);
    if (updated === undefined) continue;
    await deps.db
      .update(jobs)
      .set({
        state: 'failed',
        finishedAt: deps.now(),
        error: '変換の仕事が見つからなくなったので、待ちに戻した',
      })
      .where(and(eq(jobs.mediaId, row.id), inArray(jobs.state, ['queued', 'active'])));
    requeued += 1;
    deps.log.warn(
      { mediaId: row.id, programId: row.programId },
      '変換中のまま取り残された行を、待ちに戻した',
    );
  }
  return requeued;
}

/**
 * 全録から外した局の録画（放送画質が`detached`）の待ちの変換と、`convert-ring`キューを合わせる。
 *
 * - 外す前に`convert`・`convert-urgent`に積まれていた待ちのジョブは取り除き、リングを元に`convert-ring`へ積み直す
 *   （mirakcのrecords APIはもう使えない）。すでに動いているものには触らない（失敗したら、{@link requeueDetachedFailures}が積み直す）
 * - ジョブがなければ積む。優先度（リングを削除する時期までの残り）が変わっていれば変える
 *
 * @param deps - coordinatorの依存
 * @param ctx - 変換済みの行の文脈
 * @param now - 現在時刻
 * @returns 積んだ数と、優先度を変えた数
 */
async function syncRingJob(
  deps: Deps,
  ctx: ConvertContext,
  now: Date,
): Promise<{ enqueued: number; reprioritized: number }> {
  const none = { enqueued: 0, reprioritized: 0 };
  const id = jobIds.convert(ctx.media.id);
  for (const queue of [deps.queues.convert, deps.queues.convertUrgent]) {
    const old = await queue.getJob(id);
    if (old === undefined) continue;
    if ((await old.getState()) === 'active') return none;
    try {
      await old.remove();
    } catch {
      return none; // 取り除く間に動き出した。次の回に任せる
    }
  }
  let job = await deps.queues.convertRing.getJob(id);
  if (job !== undefined) {
    const state = await job.getState();
    // 完了したジョブが残っているのに行が待ちなのは、取り消した変換を積み直すとき。失敗は、少し置いてから取り除く
    if (
      state === 'completed' ||
      (state === 'failed' && (await isStaleFailed(deps, deps.queues.convertRing, id)))
    ) {
      await job.remove();
      job = undefined;
    }
  }
  if (job === undefined) {
    await enqueueConvert(deps, ctx);
    return { enqueued: 1, reprioritized: 0 };
  }
  if ((await job.getState()) === 'active') return none;
  const priority = priorityOf(ctx, now);
  if ((job.opts.priority ?? 0) === priority || priority <= 0) return none;
  await job.changePriority({ priority });
  await deps.db
    .update(jobs)
    .set({ priority, queue: queueNames.convertRing })
    .where(and(eq(jobs.mediaId, ctx.media.id), eq(jobs.state, 'queued')));
  return { enqueued: 0, reprioritized: 1 };
}

/**
 * 全録から外した局の録画の変換で、元がmirakcのrecords APIで取れずに（記録がもうない）失敗したものを、1回だけ待ちに戻す。
 * 外した時点で動いていた変換は、records APIの404で失敗する。放送画質はリングに残っている（`detached`）ので、リングを元に
 * やり直せる（`convert-ring`へ積み直されるのは、行が待ちに戻ったあとの{@link syncQueuedJobs}）。
 * 1回だけにするため、最後のジョブが`convert-ring`のものなら戻さない（リングを読んでも失敗した）。何度呼んでも同じ結果になる。
 *
 * @param deps - coordinatorの依存
 * @returns 待ちに戻した行の数
 */
export async function requeueDetachedFailures(deps: Deps): Promise<number> {
  const rows = await loadConverted(deps, eq(programMedia.status, 'failed'));
  let requeued = 0;
  for (const ctx of rows) {
    if (ctx.media.deletedAt !== null || !isRingSource(ctx)) continue;
    const [last] = await deps.db
      .select({ queue: jobs.queue, error: jobs.error })
      .from(jobs)
      .where(and(eq(jobs.mediaId, ctx.media.id), eq(jobs.kind, 'convert')))
      .orderBy(desc(jobs.createdAt))
      .limit(1);
    if (last === undefined || last.queue === queueNames.convertRing) continue;
    if (!isRecordGoneFailure(last.error)) continue;
    const [updated] = await deps.db
      .update(programMedia)
      .set({ status: 'queued' })
      .where(and(eq(programMedia.id, ctx.media.id), eq(programMedia.status, 'failed')))
      .returning({ id: programMedia.id });
    if (updated === undefined) continue;
    requeued += 1;
    deps.log.info(
      { mediaId: ctx.media.id, programId: ctx.program.id },
      '外した局の録画の変換が、記録を取れずに失敗していたので、リングを元に1回だけ積み直す',
    );
  }
  return requeued;
}

/**
 * 設定（番組ごとのルール、変換の設定、局の既定）を保存したあとの決め直し。まだ始まっていない変換（`status = queued`）について
 * `decideConversion`をやり直し、画質・変換の設定・その値が変わっていれば、行を書き換えてキューに積み直す
 * （ペイロードに値が入っているため。優先度の変更で{@link syncQueuedJobs}が行うのと同じ操作）。何度呼んでも同じ結果になる。
 *
 * - 実行中（active）のジョブと、変換中・変換済みの行には触らない
 * - 決め直した結果が「変換しない」になっても取り下げない（残す時間帯の変更も取り下げていない。そろえる）。ただし、
 *   番組ごとのルールの「変換しない」に当たるようになった待ちと、番組の残し方を「DR（放送画質）のまま残す」に変えたときの
 *   待ちは取り下げる（取り消し（`cancelled`）にする。DRのまま残す番組は、DRが全録の記録に残っていればコピーの対象になる。
 *   docs/design/dr-store.md §6）
 *
 * @param deps - coordinatorの依存
 * @returns 書き換えた行の数（取り下げた数を含む）
 */
export async function requeueChangedDecisions(deps: Deps): Promise<number> {
  const rows = await loadConverted(deps, eq(programMedia.status, 'queued'));
  if (rows.length === 0) return 0;
  const storeMode = await readSetting(deps.db, 'store.mode');
  const [rules, profiles] = await Promise.all([
    loadEnabledRules(deps.db),
    deps.db
      .select()
      .from(encodeProfiles)
      .orderBy(asc(encodeProfiles.sortOrder), asc(encodeProfiles.id)),
  ]);

  let changed = 0;
  let withdrawn = 0;
  for (const ctx of rows) {
    const { media, program, channel } = ctx;
    const decision = decideConversion({
      program: {
        name: program.name,
        description: program.description,
        startAt: program.startAt,
        endAt: program.endAt,
        genres: programGenres(program.genres),
        searchText: program.searchText,
      },
      channel: {
        id: channel.id,
        keepHoursMask: channel.keepHoursMask,
        quality: channel.quality,
        defaultProfileId: channel.defaultProfileId,
      },
      recordDurationMs: media.durationMs ?? 0,
      rules,
      profiles,
      kept: ctx.kept !== null,
      storeMode,
    });
    if (!decision.convert) {
      // 変換しないルールに当たるようになった待ちと、DRのまま残す番組の待ちは取り下げる（ほかの理由では取り下げない）
      if (
        (decision.reason === 'rule_skip' || decision.reason === 'dr_store') &&
        (await removeQueuedJobs(deps, media.id))
      ) {
        // 予約で録ったDR（ファイル）は、コピーせずにそのまま残す。期限を変換済みの保持期間にする（取り込みと同じ決め方）
        const recordedTo = ctx.broadcast?.status === 'recorded' ? ctx.broadcast.recordedTo : null;
        const recordedExpiresAt =
          decision.reason === 'dr_store' && recordedTo !== null
            ? new Date(
                recordedTo.getTime() +
                  resolveRetentionDays(
                    rules,
                    {
                      name: program.name,
                      description: program.description,
                      genres: programGenres(program.genres),
                      searchText: program.searchText,
                    },
                    { id: channel.id, retentionDays: channel.retentionDays },
                  ) *
                    DAY_MS,
              )
            : null;
        await withdrawQueued(deps, media, decision.reason, recordedExpiresAt);
        withdrawn += 1;
      }
      continue;
    }
    const profile = profiles.find((p) => p.id === decision.profileId);
    if (profile === undefined) continue;
    const snapshot = profileSnapshotSchema.parse({
      id: profile.id,
      name: profile.name,
      fpsMode: profile.fpsMode,
      deinterlace: profile.deinterlace,
      qualityParams: profile.qualityParams,
      extraArgs: profile.extraArgs,
    });
    const current = profileSnapshotSchema.safeParse(media.profileSnapshot);
    if (
      media.quality === decision.quality &&
      media.profileId === profile.id &&
      current.success &&
      isDeepStrictEqual(current.data, snapshot)
    ) {
      continue;
    }

    if (!(await removeQueuedJobs(deps, media.id))) continue;

    const [updated] = await deps.db
      .update(programMedia)
      .set({ quality: decision.quality, profileId: profile.id, profileSnapshot: snapshot })
      .where(and(eq(programMedia.id, media.id), eq(programMedia.status, 'queued')))
      .returning({ id: programMedia.id });
    if (updated === undefined) continue; // 更新の間に始まった（行がqueuedでなくなった）
    changed += 1;
    deps.log.info(
      {
        mediaId: media.id,
        programId: program.id,
        quality: { before: media.quality, after: decision.quality },
        profile: { before: media.profileId, after: profile.id },
      },
      '変換待ちを新しい設定で決め直した',
    );
    const fresh = await loadConvertContext(deps, media.id);
    if (fresh !== null) await enqueueConvert(deps, fresh);
  }
  if (withdrawn > 0)
    deps.log.info(
      { withdrawn },
      '変換しないルール、またはDRのまま残す設定に当たる変換待ちを取り下げた',
    );
  return changed + withdrawn;
}

/**
 * 番組の残し方を「変換して残す」に戻したあと、DRのまま残す設定に変えたときに取り下げた変換（{@link requeueChangedDecisions}）を、
 * 変換待ちに戻す（積むのは続く`syncQueuedJobs`）。DRが全録の記録か予約のファイルに残っていて、まだコピーしていない（コピー中でない）
 * 番組のみ。コピー済みの番組は変換しない（D6）。コピー中の番組は、コピーが済めばコピー済みになる。何度呼んでも同じ結果になる。
 *
 * 取り下げた変換は、DRの行の変換しない理由が`dr_store`の、取り消し（`cancelled`）の行として見分ける（DRのまま残す設定の間は
 * 変換の行を作らないので、ほかにこの組はない）。
 *
 * @param deps - coordinatorの依存
 * @returns 変換待ちに戻した数
 * @see docs/design/dr-store.md §6
 */
export async function reviveStoreWithdrawals(deps: Deps): Promise<number> {
  if ((await readSetting(deps.db, 'store.mode')) !== 'convert') return 0;
  const rows = await deps.db
    .select({ id: programMedia.id, dr: broadcast })
    .from(programMedia)
    .innerJoin(
      broadcast,
      and(eq(broadcast.kind, 'broadcast'), eq(broadcast.recordingId, programMedia.recordingId)),
    )
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'cancelled'),
        isNull(programMedia.deletedAt),
        eq(broadcast.convertSkipReason, 'dr_store'),
        inArray(broadcast.status, ['available', 'detached', 'recorded']),
        isNull(broadcast.deletedAt),
      ),
    );
  let revived = 0;
  for (const { id, dr } of rows) {
    if (dr.storeCopy === 'copying') continue;
    await deps.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(programMedia)
        .set({ status: 'queued' })
        .where(and(eq(programMedia.id, id), eq(programMedia.status, 'cancelled')))
        .returning({ id: programMedia.id });
      if (updated === undefined) return;
      await tx
        .update(programMedia)
        .set({
          convertSkipReason: null,
          ...(dr.fallbackCopyAt === null ? { storeCopy: null } : {}),
        })
        .where(and(eq(programMedia.id, dr.id), eq(programMedia.convertSkipReason, 'dr_store')));
      revived += 1;
    });
  }
  if (revived > 0)
    deps.log.info({ revived }, 'DRのまま残す設定に変えたときに取り下げた変換を、変換待ちに戻した');
  return revived;
}

/**
 * 変換の待ちのジョブをキューから取り除く。始まっているジョブには触らない（`false`を返し、次の回に任せる）。
 * 取り除けなければ、動き出したものとして`false`にする。
 *
 * @param deps - coordinatorの依存
 * @param mediaId - 変換済みの`program_media`のID
 * @returns 取り除けたら（またはジョブがなければ）`true`
 */
async function removeQueuedJobs(deps: Deps, mediaId: number): Promise<boolean> {
  const id = jobIds.convert(mediaId);
  const queued = [
    await deps.queues.convert.getJob(id),
    await deps.queues.convertUrgent.getJob(id),
    await deps.queues.convertRing.getJob(id),
  ].filter((job) => job !== undefined);
  for (const job of queued) {
    if ((await job.getState()) === 'active') return false;
  }
  try {
    for (const job of queued) await job.remove();
  } catch {
    return false;
  }
  return true;
}

/**
 * 変換待ちの行を取り消し（`cancelled`。画面の「変換を取り消す」と同じ状態で、あとからやり直せる）にして、DRの行に
 * 変換しない理由（`rule_skip`または`dr_store`）を書く。更新の間に始まった行（`queued`でなくなった）には触らない。
 *
 * @param deps - coordinatorの依存
 * @param media - 変換済みの行（IDと録画のID）
 * @param reason - DRの行に書く、変換しない理由
 * @param recordedExpiresAt - 予約で録ったDR（ファイル）の新しい期限。変えなければnull
 */
async function withdrawQueued(
  deps: Deps,
  media: Pick<typeof programMedia.$inferSelect, 'id' | 'recordingId'>,
  reason: 'rule_skip' | 'dr_store',
  recordedExpiresAt: Date | null,
): Promise<void> {
  await deps.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(programMedia)
      .set({ status: 'cancelled' })
      .where(and(eq(programMedia.id, media.id), eq(programMedia.status, 'queued')))
      .returning({ id: programMedia.id });
    if (updated === undefined) return;
    await tx
      .update(jobs)
      .set({ state: 'cancelled', finishedAt: deps.now(), metrics: null })
      .where(
        and(
          eq(jobs.mediaId, media.id),
          eq(jobs.kind, 'convert'),
          inArray(jobs.state, ['queued', 'active']),
        ),
      );
    await tx
      .update(programMedia)
      .set({ convertSkipReason: reason })
      .where(
        and(eq(programMedia.kind, 'broadcast'), eq(programMedia.recordingId, media.recordingId)),
      );
    if (recordedExpiresAt !== null)
      await tx
        .update(programMedia)
        .set({ expiresAt: recordedExpiresAt })
        .where(
          and(
            eq(programMedia.kind, 'broadcast'),
            eq(programMedia.recordingId, media.recordingId),
            eq(programMedia.status, 'recorded'),
          ),
        );
  });
}

/** {@link cancelStaleConverts}の結果 */
export interface CancelSweepSummary {
  /** 待っていたので、キューから取り除いたジョブの数 */
  removed: number;
  /** 実行中だったので、止めるシグナルを出したジョブの数 */
  signalled: number;
}

/**
 * 取り消した変換（`program_media`が`cancelled`）のBullMQのジョブを片づける。何度呼んでも同じ結果になる。
 *
 * - 待っている（waiting / prioritized / delayed）ジョブは、キューから取り除く
 * - 実行中のジョブには、止めるシグナル（Redisのキー）を出す。encoderは数秒おきにこれを見て、外部コマンドと切り出しを止め、
 *   作業領域を片づけ、失敗にも再試行にもせずに終わる（encoderは複数台・別のマシンでもよいので、シグナルはRedisに置く）
 *
 * 画面の「変換を取り消す」が行を取り消しにしたあとの突き合わせと、定期の突き合わせの両方から呼ぶ（取りこぼしの保険）。
 *
 * @param deps - coordinatorの依存
 * @returns 取り除いたジョブと、止めるシグナルを出したジョブの数
 */
export async function cancelStaleConverts(deps: Deps): Promise<CancelSweepSummary> {
  const summary: CancelSweepSummary = { removed: 0, signalled: 0 };
  const queues = [deps.queues.convert, deps.queues.convertUrgent, deps.queues.convertRing];
  const found = (
    await Promise.all(
      queues.map((queue) => queue.getJobs(['waiting', 'prioritized', 'delayed', 'active'])),
    )
  ).flat();
  if (found.length === 0) return summary;

  const mediaIds = [...new Set(found.map((job) => job.data.mediaId))];
  const cancelled = new Set(
    (
      await deps.db
        .select({ id: programMedia.id })
        .from(programMedia)
        .where(and(inArray(programMedia.id, mediaIds), eq(programMedia.status, 'cancelled')))
    ).map((row) => row.id),
  );
  if (cancelled.size === 0) return summary;

  for (const job of found) {
    const { mediaId, programId } = job.data;
    if (!cancelled.has(mediaId)) continue;
    const state = await job.getState();
    if (state === 'active') {
      await deps.redis.set(redisKeys.convertCancel(mediaId), '1', 'EX', CANCEL_SIGNAL_TTL_SECONDS);
      summary.signalled += 1;
      deps.log.info({ mediaId, programId }, '変換を止める合図を出した（実行中）');
      continue;
    }
    // 一覧を取ってから終わったジョブ（取り消しの完了）は、積み直しのときに取り除かれるので、ここでは消さない
    if (state === 'completed') continue;
    try {
      await job.remove();
    } catch {
      continue; // 取り除く間に動き出した。次の回で止めるシグナルを出す
    }
    summary.removed += 1;
    deps.log.info({ mediaId, programId }, '取り消した変換をキューから取り除いた（始める前）');
  }

  // 履歴（jobs）も取り消しにそろえる。画面から取り消したときはwebが先に書くので、通常は何も当たらない
  await deps.db
    .update(jobs)
    .set({ state: 'cancelled', finishedAt: deps.now() })
    .where(
      and(
        inArray(jobs.mediaId, [...cancelled]),
        eq(jobs.kind, 'convert'),
        inArray(jobs.state, ['queued', 'active']),
      ),
    );
  return summary;
}
