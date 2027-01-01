/**
 * 予約で録ったDRの取り込み。
 *
 * 録画の仕組み（mirakc B）が書いたファイルをprogram_media（kind = broadcast、status = recorded。録画の行は origin = reservation）に載せ、
 * 変換をconvertキューに積む（元はファイル）。予約の行は結果（finished／failed）に更新し、「残す」の指定があれば残す。
 * 何度呼んでも同じ結果になる（予約にすでに実体が結びついていれば何もしない）。呼ぶのは`./sync`と`./sweep`。
 * 録画中の予約には、始めから再生するための行（status = recording_file）を作り、取り込みが同じ行を録画済みにする。
 *
 * @see docs/design/reservation.md §3.2
 * @see docs/design/reservation.md §3.3
 * @see docs/design/reservation.md §3.4
 * @module
 */
import { stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  type Reservation,
  channels,
  encodeProfiles,
  ensureReservationRecording,
  insertKeep,
  programMedia,
  programs,
  readSetting,
  recordings,
  reservations,
  storages,
} from '@mirune/shared/db';
import {
  decideConversion,
  decideRecordedRange,
  describeReservationFailure,
  formatReservationGap,
  formatReservationMinutes,
  formatReservationStart,
  isShortRecording,
  resolveRetentionDays,
} from '@mirune/shared/domain';
import { profileSnapshotSchema } from '@mirune/shared/queue';
import { DAY_MS, type Deps } from '../deps';
import { enqueueConvert, loadConvertContext } from '../convert-jobs';
import { raiseNotification } from '../notify';
import { loadEnabledRules, programGenres } from '../rules';
import { enqueueStoryboard } from '../storyboard';

/** 通知の本文で、日時と局名のあいだに入れる全角の空白（docs/design/ui-wording.md §1） */
const GAP = '\u3000';

/** {@link importRecording}の結果 */
export type ImportOutcome =
  | { kind: 'imported'; mediaId: number; isPartial: boolean }
  /** ファイルがない・空だった */
  | { kind: 'empty' }
  /** すでに取り込んである */
  | { kind: 'already' };

/** {@link importRecording}の入力 */
export interface ImportInput {
  /** 取り込む予約 */
  reservation: Reservation;
  /** 録画が終わった時刻（stoppedを受けた時刻。遅れて取り込むときはいま） */
  stoppedAt: Date;
  /** 録画の仕組みの失敗の理由（成功ならnull）。ファイルがあれば録れた分を取り込み、予約はfailedのまま */
  failedReason: string | null;
  /** 予約が取り消されたあとの取り込み（録れた分は残す。予約はcancelledのまま） */
  cancelled?: boolean;
  /** 続きを録るので、通知を出さない（鎖の最後の予約が終わったときに1件にまとめる。docs/design/reservation.md §7.1） */
  quiet?: boolean;
}

/**
 * 予約のcontentPath（archiveのルートからの相対）を絶対パスにする。
 *
 * @param archiveRoot archiveのルート
 * @param contentPath 予約のcontentPath
 * @returns 絶対パス。ルートの外を指す、または空ならnull
 */
export function reserveFilePath(archiveRoot: string, contentPath: string | null): string | null {
  if (contentPath === null || contentPath === '' || contentPath.startsWith('/')) return null;
  const root = resolve(archiveRoot);
  const full = resolve(root, contentPath);
  const rel = relative(root, full);
  if (rel === '' || rel.startsWith('..')) return null;
  return full;
}

/**
 * ファイルの大きさ（通常ファイルのみ）。
 *
 * @param path ファイルのパス。nullなら0
 * @returns バイト数。ファイルがなければ0
 */
export async function recordedFileSize(path: string | null): Promise<number> {
  if (path === null) return 0;
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

/**
 * 録画中の予約のDRの行（status = recording_file）を作る（docs/design/reservation.md §16.2）。予約を録画中にした同期から呼ぶ。
 * 始めから再生するための行で、取り込み（importRecording）が同じ行を録画済み（recorded）にする。
 * mode = tuner で録画中の予約だけ。すでに実体が結びついていれば何もしない（何度呼んでも同じ）。
 *
 * @param deps coordinatorの依存
 * @param reservationId 予約のID
 * @returns 作った行（program_media）のID。作らなかったらnull
 */
export async function openRecordingMedia(
  deps: Deps,
  reservationId: number,
): Promise<number | null> {
  const { db } = deps;
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, reservationId))
      .for('update');
    if (current?.mode !== 'tuner' || current.status !== 'recording' || current.mediaId !== null) {
      return null;
    }
    const path = reserveFilePath(deps.archiveRoot, current.contentPath);
    if (path === null) return null;
    const [program] = await tx.select().from(programs).where(eq(programs.id, current.programId));
    if (program === undefined) return null;
    const recordedFrom = new Date(
      Math.max(program.startAt.getTime(), current.recordingStartedAt?.getTime() ?? 0),
    );
    const recordingId = await ensureReservationRecording(tx, {
      programId: current.programId,
      reservationId: current.id,
      recordedFrom,
    });
    const [media] = await tx
      .insert(programMedia)
      .values({
        programId: current.programId,
        recordingId,
        kind: 'broadcast',
        status: 'recording_file',
        storageId: current.storageId,
        path,
        recordedFrom,
      })
      .onConflictDoNothing()
      .returning({ id: programMedia.id });
    if (media === undefined) return null;
    await tx.update(reservations).set({ mediaId: media.id }).where(eq(reservations.id, current.id));
    deps.log.info(
      { reservationId, programId: current.programId, mediaId: media.id },
      '録画中の予約の再生用の行を作った',
    );
    return media.id;
  });
}

/**
 * 録画中に作った行（recording_file）を消して、予約の実体の結びつきを外す。1バイトも録れなかったとき（何も録れていなければ何もしない）。
 *
 * @param deps DB
 * @param reservationId 予約のID
 */
export async function dropRecordingMedia(deps: Deps, reservationId: number): Promise<void> {
  await deps.db.transaction(async (tx) => {
    const [current] = await tx
      .select({ mediaId: reservations.mediaId })
      .from(reservations)
      .where(eq(reservations.id, reservationId))
      .for('update');
    if (current?.mediaId == null) return;
    const [media] = await tx
      .select({ status: programMedia.status })
      .from(programMedia)
      .where(eq(programMedia.id, current.mediaId));
    if (media?.status !== 'recording_file') return;
    await tx.update(reservations).set({ mediaId: null }).where(eq(reservations.id, reservationId));
    await tx.delete(programMedia).where(eq(programMedia.id, current.mediaId));
  });
}

/**
 * 録画の結果を取り込む。ファイルがなければ`empty`（呼び出し側が予約をfailedにする）。
 * 予約の行を押さえてから実体を作るので、同じ予約を2回取り込まない。
 *
 * @param deps coordinatorの依存
 * @param input 取り込む予約と、録画が終わった時刻・失敗の理由
 * @returns 取り込んだ（`imported`）、ファイルがない・空（`empty`）、取り込み済み（`already`）のいずれか
 */
export async function importRecording(deps: Deps, input: ImportInput): Promise<ImportOutcome> {
  const { db, log, now } = deps;
  const { reservation } = input;
  const path = reserveFilePath(deps.archiveRoot, reservation.contentPath);
  const size = await recordedFileSize(path);
  if (path === null || size <= 0) {
    // 1バイトも録れていない：録画中に作った行（recording_file）は残さない（docs/design/reservation.md §16.2）
    await dropRecordingMedia(deps, reservation.id);
    return { kind: 'empty' };
  }

  const storeMode = await readSetting(db, 'store.mode');
  const outcome = await db.transaction(async (tx): Promise<ImportOutcome> => {
    const [current] = await tx
      .select()
      .from(reservations)
      .where(eq(reservations.id, reservation.id))
      .for('update');
    if (current === undefined) throw new Error(`予約の行がない: ${reservation.id}`);
    // 録画中に作った行（recording_file）があれば、新しく作らずその行を録画済みにする（IDが変わらない。docs/design/reservation.md §16.2）
    const [open] =
      current.mediaId === null
        ? []
        : await tx
            .select()
            .from(programMedia)
            .where(eq(programMedia.id, current.mediaId))
            .for('update');
    if (open !== undefined && open.status !== 'recording_file') return { kind: 'already' };
    const [program] = await tx.select().from(programs).where(eq(programs.id, current.programId));
    if (program === undefined) throw new Error(`番組がない: ${current.programId}`);
    const [channel] = await tx.select().from(channels).where(eq(channels.id, current.channelId));
    if (channel === undefined) throw new Error(`局がない: ${current.channelId}`);

    const range = decideRecordedRange({
      recordingStartedAt: current.recordingStartedAt,
      stoppedAt: input.stoppedAt,
      programStart: program.startAt,
      programEnd: program.endAt,
    });
    // DRの期限は局のDRの期間（約2日）。変換済みがないうちは自動削除が消さない（retention）。
    // DRのまま残す設定（store.mode = dr）のときは、変換済みの保持期間（ルール → 局の既定）で残す（変換済みがないので、期限で消す）
    const drDays =
      storeMode === 'dr'
        ? resolveRetentionDays(
            await loadEnabledRules(tx),
            {
              name: program.name,
              description: program.description,
              genres: programGenres(program.genres),
              searchText: program.searchText,
            },
            { id: channel.id, retentionDays: channel.retentionDays },
          )
        : Number(channel.ringDays);
    const expiresAt = new Date(range.recordedTo.getTime() + drDays * DAY_MS);
    const recordingId =
      open?.status === 'recording_file'
        ? open.recordingId
        : await ensureReservationRecording(tx, {
            programId: current.programId,
            reservationId: current.id,
            recordedFrom: range.recordedFrom,
          });
    const recordedValues = {
      status: 'recorded',
      storageId: current.storageId,
      path,
      sizeBytes: size,
      durationMs: range.durationMs,
      recordedFrom: range.recordedFrom,
      recordedTo: range.recordedTo,
      isPartial: range.isPartial,
      expiresAt,
    } as const;
    const [media] =
      open?.status === 'recording_file'
        ? await tx
            .update(programMedia)
            .set(recordedValues)
            .where(eq(programMedia.id, open.id))
            .returning({ id: programMedia.id })
        : await tx
            .insert(programMedia)
            .values({
              programId: current.programId,
              recordingId,
              kind: 'broadcast',
              ...recordedValues,
            })
            .returning({ id: programMedia.id });
    if (media === undefined) throw new Error('DRの行を作れなかった');
    if (open?.status === 'recording_file') {
      await tx
        .update(recordings)
        .set({ recordedFrom: range.recordedFrom })
        .where(eq(recordings.id, recordingId));
    }
    if (current.storageId !== null) {
      await tx
        .update(storages)
        .set({ usedBytes: sql`${storages.usedBytes} + ${size}` })
        .where(eq(storages.id, current.storageId));
    }
    const status =
      input.cancelled === true ? 'cancelled' : input.failedReason === null ? 'finished' : 'failed';
    await tx
      .update(reservations)
      .set({
        status,
        mediaId: media.id,
        failedReason: input.failedReason,
        syncedAt: now(),
      })
      .where(eq(reservations.id, current.id));
    // 録画の完了時に残す。持ち主は予約の作った人（いなければ共通。docs/design/users.md §8）。取り消した予約では残さない
    if (current.keepAfter && input.cancelled !== true) {
      await insertKeep(tx, { programId: current.programId, userId: current.createdBy });
    }
    return { kind: 'imported', mediaId: media.id, isPartial: range.isPartial };
  });
  if (outcome.kind !== 'imported') return outcome;

  log.info(
    {
      reservationId: reservation.id,
      programId: reservation.programId,
      mediaId: outcome.mediaId,
      sizeBytes: size,
      isPartial: outcome.isPartial,
      failedReason: input.failedReason,
    },
    '予約で録ったDRを取り込んだ',
  );
  // ストーリーボードも、予約で録ったDRに低い優先度で作る（docs/design/storyboard.md §3）
  await enqueueStoryboard(deps, { mediaId: outcome.mediaId, kind: 'broadcast', path });
  await queueReservationConvert(deps, outcome.mediaId).catch((error: unknown) => {
    log.error({ err: error, mediaId: outcome.mediaId }, '予約で録ったDRの変換を積めなかった');
  });
  // 取り消した続きは、録り終えたのではないので鎖の通知を出さない
  if (input.quiet !== true && !(input.cancelled === true && reservation.continuesId !== null)) {
    await (
      reservation.continuesId === null
        ? notifyImported(deps, reservation, outcome.mediaId, input.failedReason)
        : notifyChainEnd(deps, reservation.id)
    ).catch((error: unknown) => {
      log.warn({ err: error, reservationId: reservation.id }, '予約の結果の通知を出せなかった');
    });
  }
  return outcome;
}

/**
 * 予約で録ったDRの変換を積む（docs/design/reservation.md §3.4）。残す時間帯・全録のオン／オフに関わらず変換する
 * （予約は「録って見たい」意思表示のため）。画質と変換の設定は「ルール → ジャンル → 局の既定」のまま。
 * 変換の行がすでにあれば何もしない（取り込み漏れの保険の走査から呼んでも同じ結果になる）。
 *
 * @param deps coordinatorの依存
 * @param broadcastMediaId 取り込んだDRの行（program_media）のID
 * @returns 変換を積んだらtrue。積まなかった（すでにある、変換しない、保存先がないなど）ならfalse
 */
export async function queueReservationConvert(
  deps: Deps,
  broadcastMediaId: number,
): Promise<boolean> {
  const { db, log } = deps;
  const [row] = await db
    .select({ media: programMedia, program: programs, channel: channels })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(and(eq(programMedia.id, broadcastMediaId), eq(programMedia.kind, 'broadcast')));
  if (row?.media.status !== 'recorded') return false;
  const [existing] = await db
    .select({ id: programMedia.id })
    .from(programMedia)
    .where(
      and(eq(programMedia.kind, 'converted'), eq(programMedia.recordingId, row.media.recordingId)),
    )
    .limit(1);
  if (existing !== undefined) return false;

  const [rules, profiles, archives] = await Promise.all([
    loadEnabledRules(db),
    db.select().from(encodeProfiles).orderBy(asc(encodeProfiles.sortOrder), asc(encodeProfiles.id)),
    db
      .select()
      .from(storages)
      .where(and(eq(storages.kind, 'archive'), eq(storages.enabled, true)))
      .orderBy(desc(sql`${storages.totalBytes} - ${storages.usedBytes}`), asc(storages.id)),
  ]);
  const { media, program, channel } = row;
  const storeMode = await readSetting(db, 'store.mode');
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
    // 予約は時間帯に関わらず変換する
    kept: true,
    storeMode,
  });
  if (!decision.convert) {
    log.info({ mediaId: media.id, reason: decision.reason }, '予約で録ったDRを変換しない');
    await db
      .update(programMedia)
      .set({ convertSkipReason: decision.reason })
      .where(eq(programMedia.id, media.id));
    return false;
  }
  const target = archives[0];
  if (target === undefined) {
    log.warn(
      { mediaId: media.id },
      '変換版の保存先（archive）がないので、予約で録ったDRの変換を積めない',
    );
    await db
      .update(programMedia)
      .set({ convertSkipReason: 'no_archive' })
      .where(eq(programMedia.id, media.id));
    return false;
  }
  const profile = profiles.find((p) => p.id === decision.profileId);
  if (profile === undefined) return false;
  const snapshot = profileSnapshotSchema.parse({
    id: profile.id,
    name: profile.name,
    fpsMode: profile.fpsMode,
    deinterlace: profile.deinterlace,
    qualityParams: profile.qualityParams,
    extraArgs: profile.extraArgs,
  });
  const [converted] = await db
    .insert(programMedia)
    .values({
      programId: media.programId,
      recordingId: media.recordingId,
      kind: 'converted',
      status: 'queued',
      quality: decision.quality,
      profileId: profile.id,
      profileSnapshot: snapshot,
      storageId: target.id,
      durationMs: media.durationMs,
      recordedFrom: media.recordedFrom,
      recordedTo: media.recordedTo,
      isPartial: media.isPartial,
    })
    .returning({ id: programMedia.id });
  if (converted === undefined) return false;
  await db
    .update(programMedia)
    .set({ convertSkipReason: null })
    .where(eq(programMedia.id, media.id));
  const ctx = await loadConvertContext(deps, converted.id);
  if (ctx === null) return false;
  const priority = await enqueueConvert(deps, ctx);
  log.info(
    {
      mediaId: converted.id,
      programId: media.programId,
      reservationId: ctx.recording.reservationId,
      quality: decision.quality,
      profile: profile.name,
      priority,
    },
    '予約で録ったDRの変換を積んだ',
  );
  return true;
}

/**
 * 失敗・途中までの通知（docs/design/reservation.md §7.1）。予約ごとに1回。
 *
 * @param deps coordinatorの依存
 * @param reservation 取り込んだ予約
 * @param mediaId 取り込んだDRの行のID
 * @param failedReason 録画の仕組みの失敗の理由。成功ならnull
 */
export async function notifyImported(
  deps: Deps,
  reservation: Reservation,
  mediaId: number,
  failedReason: string | null,
): Promise<void> {
  const [row] = await deps.db
    .select({
      name: programs.name,
      channelName: channels.name,
      startAt: programs.startAt,
      programDurationMs: programs.durationMs,
      durationMs: programMedia.durationMs,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programMedia.id, mediaId));
  if (row === undefined) return;
  const when = `${formatReservationStart(row.startAt)}${GAP}${row.channelName}`;
  if (failedReason !== null) {
    await raiseNotification(deps, {
      kind: 'reservation_failed',
      severity: 'error',
      message: `予約した『${row.name}』（${when}）を途中までしか録画できませんでした。${describeReservationFailure(failedReason)}録画できた分は録画一覧から再生できます。`,
      payload: { reservationId: reservation.id, programId: reservation.programId, failedReason },
      dedupeKey: `reservation_failed:${reservation.id}`,
      once: true,
    });
    return;
  }
  const recorded = row.durationMs ?? 0;
  if (isShortRecording(recorded, row.programDurationMs)) {
    await raiseNotification(deps, {
      kind: 'reservation_partial',
      severity: 'info',
      message: `予約した『${row.name}』（${when}）は途中までしか録画できませんでした（${formatReservationMinutes(recorded)}／${formatReservationMinutes(row.programDurationMs)}）。録画の途中で問題が発生したためです。録画できた分は録画一覧から再生できます。`,
      payload: { reservationId: reservation.id, programId: reservation.programId },
      dedupeKey: `reservation_partial:${reservation.id}`,
      once: true,
    });
  }
}

/**
 * 途切れた録画の続き（continues_idの鎖）の最後の予約が終わったときの通知を、鎖で1件だけ出す（docs/design/reservation.md §7.1）。
 * 続きが録れていれば情報（途切れた間は番組の長さから録れた長さの合計を引いた分）、録れていなければエラー。
 *
 * @param deps coordinatorの依存
 * @param lastId 鎖の最後の予約のID
 */
async function notifyChainEnd(deps: Deps, lastId: number): Promise<void> {
  const chain: (typeof reservations.$inferSelect)[] = [];
  for (let id: number | null = lastId; id !== null && chain.length < 20;) {
    const [row] = await deps.db.select().from(reservations).where(eq(reservations.id, id));
    if (row === undefined) break;
    chain.push(row);
    id = row.continuesId;
  }
  const head = chain.at(-1);
  if (head === undefined) return;
  const mediaIds = chain.flatMap((r) => (r.mediaId === null ? [] : [r.mediaId]));
  const [row] = await deps.db
    .select({
      name: programs.name,
      channelName: channels.name,
      startAt: programs.startAt,
      programDurationMs: programs.durationMs,
    })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programs.id, head.programId));
  if (row === undefined) return;
  const media =
    mediaIds.length === 0
      ? []
      : await deps.db
          .select({ durationMs: programMedia.durationMs })
          .from(programMedia)
          .where(inArray(programMedia.id, mediaIds));
  const recorded = media.reduce((sum, m) => sum + (m.durationMs ?? 0), 0);
  const resumed = chain.some((r) => r.continuesId !== null && r.mediaId !== null);
  const when = `${formatReservationStart(row.startAt)}${GAP}${row.channelName}`;
  const payload = { reservationId: head.id, programId: head.programId };
  await raiseNotification(deps, {
    kind: resumed ? 'reservation_partial' : 'reservation_failed',
    severity: resumed ? 'info' : 'error',
    message: resumed
      ? `予約した『${row.name}』（${when}）は、録画が途中で途切れました。続きは録画しましたが、途切れた間（${formatReservationGap(row.programDurationMs - recorded)}）は録画できていません。録画一覧から再生できます。`
      : `予約した『${row.name}』（${when}）は、録画が途中で途切れ、続きを録画できませんでした。録画できた分は録画一覧から再生できます。`,
    payload,
    dedupeKey: `reservation_resume_end:${head.id}`,
    once: true,
  });
}

/**
 * 録画の結果を読めたが、ファイルがなかった・空だった予約を失敗にする（取り込みの`empty`のあと）。通知を出す。
 *
 * @param deps coordinatorの依存
 * @param reservation 失敗にする予約
 * @param failedReason 失敗の理由
 */
export async function failReservation(
  deps: Deps,
  reservation: Reservation,
  failedReason: string,
): Promise<void> {
  const { db, log, now } = deps;
  const [updated] = await db
    .update(reservations)
    .set({ status: 'failed', failedReason, syncedAt: now() })
    .where(
      and(
        eq(reservations.id, reservation.id),
        sql`${reservations.status} not in ('cancelled', 'failed', 'expired')`,
      ),
    )
    .returning({ id: reservations.id });
  if (updated === undefined) return;
  log.warn(
    { reservationId: reservation.id, programId: reservation.programId, failedReason },
    '予約の録画に失敗した',
  );
  if (reservation.continuesId !== null) {
    await notifyChainEnd(deps, reservation.id);
    return;
  }
  const [row] = await db
    .select({ name: programs.name, channelName: channels.name, startAt: programs.startAt })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programs.id, reservation.programId));
  if (row === undefined) return;
  await raiseNotification(deps, {
    kind: 'reservation_failed',
    severity: 'error',
    message: `予約した『${row.name}』（${formatReservationStart(row.startAt)}${GAP}${row.channelName}）を録画できませんでした。${describeReservationFailure(failedReason)}予約の一覧で、同じ時間帯の予約を確認してください。`,
    payload: { reservationId: reservation.id, programId: reservation.programId, failedReason },
    dedupeKey: `reservation_failed:${reservation.id}`,
    once: true,
  });
}

/**
 * 予約のcontentPathのディレクトリ（archiveのルートからの相対）。登録の前にcoordinatorが作る（docs/design/reservation.md §13.1）。
 *
 * @param archiveRoot archiveのルート
 * @param contentPath 予約のcontentPath
 * @returns 録画先のディレクトリのパス
 */
export const reserveDirOf = (archiveRoot: string, contentPath: string): string =>
  join(archiveRoot, contentPath, '..');
