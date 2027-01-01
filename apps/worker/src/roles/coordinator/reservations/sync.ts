/**
 * 予約と録画の仕組み（予約・視聴用のmirakc B）の突き合わせ（reservationキューの`sync`）。
 *
 * 「DBの予約とBの予約を突き合わせて差を直す」1本の関数（{@link syncReservations}）で、webのシグナル・Bのイベント・
 * 5分ごとの定期・起動時のどれで呼ばれても同じ結果になる（全録の突き合わせ`reconcile`と同じ流儀）。DBに書くのはcoordinatorだけ。
 * 登録、時刻の追従、取り消し、録画の開始・終了の取り込み、途切れた録画の続き、Bに登録できない予約の自前の録画を扱う。
 *
 * キューは`reservation`、ペイロードは`@mirune/shared/queue`の`reservationPayloadSchema`。ジョブを積むのはweb（予約の作成・取り消し）、
 * Bのイベントを受けるcoordinatorの処理、定期の処理、このファイル自身（開始の間際・続きの確かめ）。
 * Bに届かなければ全録の局の予約の片づけだけを行い、残りは次の回に任せる。
 *
 * @see docs/design/reservation.md §2
 * @see docs/design/reservation.md §3.2
 * @see docs/design/reservation.md §13.1
 * @module
 */
import { mkdir } from 'node:fs/promises';
import { and, eq, inArray, ne } from 'drizzle-orm';
import {
  type Reservation,
  channels,
  loadReserveTuners,
  programs,
  reservations,
} from '@mirune/shared/db';
import {
  NOT_REGISTERED_WARN_MS,
  RESERVATION_TAG,
  formatReservationStart,
  isTerminalFailure,
  reservationIdFromTags,
  reservationTagOf,
  statusFromScheduleState,
  tunerChannelTypes,
} from '@mirune/shared/domain';
import {
  MirakcApiError,
  type MirakcRecordingRecorder,
  type MirakcRecordingSchedule,
} from '@mirune/shared/mirakc';
import { jobIds } from '@mirune/shared/queue';
import type { Deps } from '../deps';
import { raiseNotification } from '../notify';
import { recomputeConflicts } from './conflicts';
import {
  dropRecordingMedia,
  failReservation,
  importRecording,
  notifyImported,
  openRecordingMedia,
  recordedFileSize,
  reserveDirOf,
  reserveFilePath,
} from './import';
import {
  SELF_RECORD_LEAD_MS,
  type SelfRecordOutcome,
  isSelfRecording,
  startSelfRecording,
  stopSelfRecording,
} from './self-record';
import { settleTimeshiftReservations } from './timeshift';

/** {@link syncReservations}の結果（回ごとの件数） */
export interface ReservationSyncSummary {
  /** Bに登録した（または自分の予約として取り込んだ）数 */
  registered: number;
  /** BのEPGにまだなく、番組情報を待っている数 */
  waitingEpg: number;
  /** 録画中にした（自分で録り始めたものを含む）数 */
  recording: number;
  /** 録画の結果を取り込んだ数 */
  imported: number;
  /** 失敗にした数 */
  failed: number;
  /** 取り消しをBに反映した数 */
  cancelled: number;
  /** Bに届かなかった（今回は何もしていない） */
  backendDown: boolean;
}

/**
 * 件数がすべて0の結果を作る。
 *
 * @returns 空の結果
 */
const emptySummary = (): ReservationSyncSummary => ({
  registered: 0,
  waitingEpg: 0,
  recording: 0,
  imported: 0,
  failed: 0,
  cancelled: 0,
  backendDown: false,
});

/** DBのトランザクション */
type Tx = Parameters<Parameters<Deps['db']['transaction']>[0]>[0];

/**
 * エラーの理由の文字列。
 *
 * @param error 捕まえた値
 * @returns メッセージ
 */
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * 予約の状態などを書き、同期した時刻（synced_at）を更新する。
 *
 * @param db DBまたはトランザクション
 * @param id 予約のID
 * @param values 書き込む列
 * @param now 同期した時刻
 */
async function setStatus(
  db: Deps['db'] | Tx,
  id: number,
  values: Partial<typeof reservations.$inferInsert>,
  now: Date,
): Promise<void> {
  await db
    .update(reservations)
    .set({ ...values, syncedAt: now })
    .where(eq(reservations.id, id));
}

/**
 * 録画の仕組みの予約の番組の時刻が変わっていれば、予約の行の開始・終了を合わせる（EPGの追従。`rescheduled`）。
 *
 * @param deps coordinatorの依存
 * @param reservation 予約
 * @param schedule Bの予約
 * @returns 書き換えたあとの予約
 */
async function followScheduleTimes(
  deps: Deps,
  reservation: Reservation,
  schedule: MirakcRecordingSchedule,
): Promise<Reservation> {
  const { startAt, duration } = schedule.program;
  if (startAt === null || duration === null) return reservation;
  return writeTimes(deps, reservation, new Date(startAt), new Date(startAt + duration));
}

/**
 * 予約の開始・終了を書き換える（変わっていなければ何もしない）。
 *
 * @param deps coordinatorの依存
 * @param reservation 予約
 * @param start 新しい開始
 * @param end 新しい終了
 * @returns 書き換えたあとの予約
 */
async function writeTimes(
  deps: Deps,
  reservation: Reservation,
  start: Date,
  end: Date,
): Promise<Reservation> {
  if (
    start.getTime() === reservation.startAt.getTime() &&
    end.getTime() === reservation.endAt.getTime()
  ) {
    return reservation;
  }
  await deps.db
    .update(reservations)
    .set({ startAt: start, endAt: end })
    .where(eq(reservations.id, reservation.id));
  deps.log.info(
    { reservationId: reservation.id, startAt: start, endAt: end },
    '予約の番組の時刻が変わった（追従）',
  );
  return { ...reservation, startAt: start, endAt: end };
}

/**
 * 録画の仕組みに予約がないうちは、予約の開始・終了を番組情報（programs）の時刻に合わせる（短縮・延長の追従。docs/design/reservation.md §3.2）。
 *
 * @param deps coordinatorの依存
 * @param reservation 予約
 * @returns 書き換えたあとの予約
 */
async function followProgramTimes(deps: Deps, reservation: Reservation): Promise<Reservation> {
  const [program] = await deps.db
    .select({ startAt: programs.startAt, endAt: programs.endAt })
    .from(programs)
    .where(eq(programs.id, reservation.programId));
  if (program === undefined || program.endAt.getTime() <= program.startAt.getTime()) {
    return reservation;
  }
  return writeTimes(deps, reservation, program.startAt, program.endAt);
}

/**
 * 予約を録画の仕組みに登録する（pending／waiting_epgの予約）。
 *
 * @param deps coordinatorの依存
 * @param reservation 登録する予約
 * @param broadcastId Bの番組ID（mirakcの番組ID）
 * @param summary 結果を数える入れ物
 */
async function registerOne(
  deps: Deps,
  reservation: Reservation,
  broadcastId: number,
  summary: ReservationSyncSummary,
): Promise<void> {
  const { db, log, now } = deps;
  const clientB = deps.clientB;
  if (clientB === undefined || reservation.contentPath === null) return;
  // 録画の仕組み（root）は親ディレクトリを0755で作るので、Mirune（coordinator）があらかじめ作っておく。
  // 自分が作ったディレクトリなら、あとで自動削除がファイルを消せる（docs/design/reservation.md §13.1）
  await mkdir(reserveDirOf(deps.archiveRoot, reservation.contentPath), { recursive: true }).catch(
    (error: unknown) => {
      log.warn(
        { err: error, reservationId: reservation.id },
        '予約の録画先のディレクトリを作れなかった',
      );
    },
  );
  try {
    await clientB.addRecordingSchedule({
      programId: broadcastId,
      options: { contentPath: reservation.contentPath, priority: reservation.priority },
      tags: [RESERVATION_TAG, reservationTagOf(reservation.id)],
    });
  } catch (error) {
    if (error instanceof MirakcApiError && error.status === 404) {
      // BのEPGにまだない番組（Bは毎時41分にしか番組情報を更新しない）。開始の間際なら自分で録る（docs/design/reservation.md §3.2）
      if (isNearStart(reservation, now())) {
        if (await selfRecord(deps, reservation, broadcastId)) summary.recording += 1;
        return;
      }
      // 次の同期でやり直す
      if (reservation.status !== 'waiting_epg') {
        await setStatus(db, reservation.id, { status: 'waiting_epg' }, now());
        // Bに渡す番組情報（受けるマーカー・コピーするファイル）を、次の10分ごとの取り込みを待たずに書き直す
        await deps.queues.epg
          .add('epg', { serviceId: null }, { jobId: jobIds.epg(null) })
          .catch((e: unknown) => {
            log.warn({ err: e }, '番組情報の取り込みの合図を積めなかった');
          });
      }
      // 開始の間際になっても登録できていなければ、そのときに自分で録る（定期の突き合わせを待たない）
      const dueAtMs = reservation.startAt.getTime() - SELF_RECORD_LEAD_MS + 1_000;
      await deps.queues.reservation
        .add(
          'reservation',
          { action: 'sync' },
          {
            jobId: jobIds.reservationNearStart(reservation.id, dueAtMs),
            delay: dueAtMs - now().getTime(),
          },
        )
        .catch((e: unknown) => {
          log.warn({ err: e, reservationId: reservation.id }, '間際の突き合わせを積めなかった');
        });
      summary.waitingEpg += 1;
      await warnNotRegistered(deps, reservation);
      return;
    }
    if (error instanceof MirakcApiError && error.status === 400) {
      // 同じ番組の予約がある。自分のタグがあれば取り込み、なければほかのツールの予約なので失敗にする
      const existing = await clientB.getRecordingSchedule(broadcastId).catch(() => null);
      if (existing !== null && reservationIdFromTags(existing.tags) === reservation.id) {
        await setStatus(
          db,
          reservation.id,
          {
            status: statusFromScheduleState(existing.state),
            externalId: String(broadcastId),
          },
          now(),
        );
        summary.registered += 1;
        return;
      }
      await failReservation(deps, reservation, 'foreign-schedule');
      summary.failed += 1;
      return;
    }
    throw error;
  }
  await setStatus(
    db,
    reservation.id,
    { status: 'scheduled', externalId: String(broadcastId) },
    now(),
  );
  summary.registered += 1;
  log.info(
    {
      reservationId: reservation.id,
      programId: reservation.programId,
      contentPath: reservation.contentPath,
    },
    '予約を録画の仕組みに登録した',
  );
}

/**
 * 開始の間際（放送中も含む）で、まだ終わっていないか。
 *
 * @param reservation 予約
 * @param at 現在時刻
 * @returns 間際ならtrue
 */
const isNearStart = (reservation: Reservation, at: Date): boolean =>
  reservation.endAt.getTime() > at.getTime() &&
  reservation.startAt.getTime() - at.getTime() <= SELF_RECORD_LEAD_MS;

/**
 * Bに登録できない予約を自分で録り始める（docs/design/reservation.md §3.2）。Bの局の受信を、予約の優先度で受けて録画先に書く。
 * 録り始めたらrecording、録り終えたら今の取り込み（importRecording）に渡す。
 *
 * @param deps coordinatorの依存
 * @param reservation 録る予約
 * @param broadcastId Bの番組ID（mirakcの番組ID）
 * @returns 自分で録り始めたらtrue
 */
async function selfRecord(
  deps: Deps,
  reservation: Reservation,
  broadcastId: number,
): Promise<boolean> {
  const { db, log, clientB } = deps;
  const dest = reserveFilePath(deps.archiveRoot, reservation.contentPath);
  const [channel] = await db
    .select({ mirakcServiceId: channels.mirakcServiceId })
    .from(channels)
    .where(eq(channels.id, reservation.channelId));
  if (clientB === undefined || dest === null || channel === undefined) return false;
  if (reservation.contentPath !== null) {
    await mkdir(reserveDirOf(deps.archiveRoot, reservation.contentPath), { recursive: true });
  }
  if (reservation.status === 'pending') {
    await setStatus(db, reservation.id, { status: 'waiting_epg' }, deps.now());
  }
  startSelfRecording(deps, {
    reservation,
    url: clientB.serviceStreamUrl(channel.mirakcServiceId),
    headers: { 'X-Mirakurun-Priority': String(reservation.priority) },
    dest,
    onStarted: async (startedAt) => {
      await db
        .update(reservations)
        .set({
          status: 'recording',
          recordingStartedAt: startedAt,
          externalId: String(broadcastId),
          failedReason: null,
          syncedAt: startedAt,
        })
        .where(and(eq(reservations.id, reservation.id), ne(reservations.status, 'cancelled')));
      await openRecordingMediaSafely(deps, reservation.id);
    },
    onDone: (outcome) => finishSelfRecording(deps, reservation.id, outcome),
  });
  log.info(
    { reservationId: reservation.id, programId: reservation.programId },
    '録画の仕組みに番組情報がないので、予約を自分で録る',
  );
  return true;
}

/**
 * 自分で録った予約の結果を決める。取り消された予約は、取り消しの片づけ（cancelOne）に任せる。
 *
 * @param deps coordinatorの依存
 * @param reservationId 予約のID
 * @param outcome 録った結果
 */
async function finishSelfRecording(
  deps: Deps,
  reservationId: number,
  outcome: SelfRecordOutcome,
): Promise<void> {
  const [current] = await deps.db
    .select()
    .from(reservations)
    .where(eq(reservations.id, reservationId));
  if (current === undefined || current.status === 'cancelled') return;
  if (outcome === 'failed-open') {
    // 開始の失敗と同じ状態にする。次の突き合わせが、放送中ならやり直し、終わっていれば失敗にして知らせる
    await setStatus(
      deps.db,
      reservationId,
      { status: 'rescheduling', failedReason: 'start-recording-failed', externalId: null },
      deps.now(),
    );
    deps.log.warn(
      { reservationId },
      '予約を自分で録り始められなかった（次の突き合わせでやり直す）',
    );
    return;
  }
  if (outcome === 'ended') await finishOne(deps, current, null, emptySummary());
  else await settleInterrupted(deps, current, emptySummary());
}

/**
 * 開始の30分前になっても登録できていない予約を知らせる（予約ごとに1回）。
 *
 * @param deps coordinatorの依存
 * @param reservation 登録できていない予約
 */
async function warnNotRegistered(deps: Deps, reservation: Reservation): Promise<void> {
  if (reservation.startAt.getTime() - deps.now().getTime() > NOT_REGISTERED_WARN_MS) return;
  const [row] = await deps.db
    .select({ name: programs.name, channelName: channels.name, channelType: channels.type })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programs.id, reservation.programId));
  if (row === undefined) return;
  const receivable = (await loadReserveTuners(deps.db)).some((tuner) =>
    tunerChannelTypes(tuner).includes(row.channelType),
  );
  const reason = receivable
    ? '番組情報の反映待ちです。開始の時刻までに反映されないときも、時刻どおりに録画を開始します。'
    : 'この番組を受信できる予約・視聴用のチューナーがありません。このままでは録画されません。';
  await raiseNotification(deps, {
    kind: 'reservation_not_registered',
    severity: 'warning',
    message: `予約した『${row.name}』（${formatReservationStart(reservation.startAt)}\u3000${row.channelName}）を予約録画のソフトに登録できていません。${reason}`,
    payload: { reservationId: reservation.id, programId: reservation.programId },
    dedupeKey: `reservation_not_registered:${reservation.id}`,
    once: true,
  });
}

/**
 * 再生用の行（recording_file）を作る。作れなくても録画と同期は止めない（次の同期でやり直す）。
 *
 * @param deps coordinatorの依存
 * @param reservationId 予約のID
 */
async function openRecordingMediaSafely(deps: Deps, reservationId: number): Promise<void> {
  await openRecordingMedia(deps, reservationId).catch((error: unknown) => {
    deps.log.warn({ err: error, reservationId }, '録画中の予約の再生用の行を作れなかった');
  });
}

/**
 * 録画中の予約に、DRの実体（録画中）を結びつける。番組表の状態が「録画中」になる。
 *
 * @param deps coordinatorの依存
 * @param reservation 録画中の予約
 * @param recorder Bの録画中のrecorder
 * @param summary 結果を数える入れ物
 */
async function markRecording(
  deps: Deps,
  reservation: Reservation,
  recorder: MirakcRecordingRecorder,
  summary: ReservationSyncSummary,
): Promise<void> {
  const startedAt = new Date(recorder.startedAt);
  if (
    reservation.status === 'recording' &&
    reservation.recordingStartedAt?.getTime() === startedAt.getTime()
  ) {
    // 配備のときに録画中だった予約など、再生用の行がまだなければ作る（docs/design/reservation.md §16.2）
    await openRecordingMediaSafely(deps, reservation.id);
    return;
  }
  await setStatus(
    deps.db,
    reservation.id,
    { status: 'recording', recordingStartedAt: startedAt },
    deps.now(),
  );
  await openRecordingMediaSafely(deps, reservation.id);
  summary.recording += 1;
  deps.log.info(
    { reservationId: reservation.id, programId: reservation.programId, startedAt },
    '予約の録画が始まった',
  );
}

/**
 * 番組が放送中か（始まっていて、終わりまで1分以上ある）。
 *
 * @param reservation 予約
 * @param at 現在時刻
 * @returns 放送中ならtrue
 */
const isAiring = (reservation: Reservation, at: Date): boolean =>
  reservation.startAt.getTime() <= at.getTime() &&
  reservation.endAt.getTime() - at.getTime() > 60_000;

/**
 * 開始に失敗して、空きができるのを待っている状態か（状態はrescheduling、理由にstart-recording-failedを持つ）。
 *
 * @param reservation 予約
 * @returns 待っているならtrue
 */
const isRetryingStart = (reservation: Reservation): boolean =>
  reservation.status === 'rescheduling' && reservation.failedReason === 'start-recording-failed';

/**
 * 開始に失敗した予約を、途中からでも録る（docs/design/reservation.md §3.2）。「今すぐ録る」が通れば、次の同期がrecordingとして拾う
 * （録画の仕組みは予約をrecordingで作り直す）。通らなければ（まだ空きがない、BのEPGにない）次の同期でやり直す。
 *
 * @param deps coordinatorの依存
 * @param reservation 開始に失敗した予約
 * @param broadcastId Bの番組ID（mirakcの番組ID）
 * @param summary 結果を数える入れ物
 */
async function retryStart(
  deps: Deps,
  reservation: Reservation,
  broadcastId: number,
  summary: ReservationSyncSummary,
): Promise<void> {
  const clientB = deps.clientB;
  if (clientB === undefined || reservation.contentPath === null) return;
  if (!isRetryingStart(reservation)) {
    await setStatus(
      deps.db,
      reservation.id,
      { status: 'rescheduling', failedReason: 'start-recording-failed' },
      deps.now(),
    );
    deps.log.warn(
      { reservationId: reservation.id, programId: reservation.programId },
      '予約の開始に失敗した。放送中は空きができしだい途中から録る',
    );
  }
  try {
    await clientB.startRecording({
      programId: broadcastId,
      options: { contentPath: reservation.contentPath, priority: reservation.priority },
      tags: [RESERVATION_TAG, reservationTagOf(reservation.id)],
    });
  } catch (error) {
    if (error instanceof MirakcApiError && error.status === 404) {
      // BのEPGにない番組は「今すぐ録る」も通らない。自分で録る（docs/design/reservation.md §3.2の9）
      if (await selfRecord(deps, reservation, broadcastId)) summary.recording += 1;
      return;
    }
    deps.log.debug(
      { reservationId: reservation.id, reason: reasonOf(error) },
      '途中からの録画はまだ始められない（次の同期でやり直す）',
    );
    await queueResumeSync(deps, reservation.id, RESUME_RETRY_MS);
    return;
  }
  summary.recording += 1;
  deps.log.info(
    { reservationId: reservation.id, programId: reservation.programId },
    '開始に失敗した予約を、途中から録り始めた',
  );
  // 「今すぐ録る」は受け付けても、すぐあとにチューナーを取れずに失敗することがある（recording.failed）。
  // そのときも空きを30秒ごとに見直すよう、確かめのジョブを積んでおく（録画中なら次の同期は何もしない）
  await queueResumeSync(deps, reservation.id, RESUME_RETRY_MS);
}

/**
 * 録画が終わった（finished、failed、途切れた）予約の結果を取り込む。
 *
 * @param deps coordinatorの依存
 * @param reservation 終わった予約
 * @param failedReason Bの失敗の理由。成功ならnull
 * @param summary 結果を数える入れ物
 */
async function finishOne(
  deps: Deps,
  reservation: Reservation,
  failedReason: string | null,
  summary: ReservationSyncSummary,
): Promise<void> {
  const outcome = await importRecording(deps, {
    reservation,
    stoppedAt: deps.now(),
    failedReason,
  });
  if (outcome.kind === 'imported') {
    summary.imported += 1;
    if (failedReason !== null) summary.failed += 1;
    return;
  }
  if (outcome.kind === 'already') return;
  await failReservation(deps, reservation, failedReason ?? 'empty-file');
  summary.failed += 1;
}

/** 続きを録るのは、放送の残りがこれより長いとき（isAiringと同じ） */
const RESUME_MIN_REMAIN_MS = 60_000;
/** 1番組につき続きを録る回数の上限 */
export const MAX_RESUMES = 5;
/** 空きを待つあいだの、続きの突き合わせの間隔 */
const RESUME_RETRY_MS = 30_000;

/**
 * 続きを録る突き合わせのジョブを積む（jobIdに実行する30秒の刻みを含め、完了したジョブと重ならないようにする）。
 *
 * @param deps coordinatorの依存
 * @param reservationId 予約のID
 * @param delayMs 実行までの待ち（ミリ秒）
 */
async function queueResumeSync(deps: Deps, reservationId: number, delayMs: number): Promise<void> {
  const slot = Math.floor((deps.now().getTime() + delayMs) / RESUME_RETRY_MS);
  await deps.queues.reservation
    .add(
      'reservation',
      { action: 'sync' },
      { jobId: jobIds.reservationResume(reservationId, slot), delay: delayMs },
    )
    .catch((e: unknown) => {
      deps.log.warn({ err: e, reservationId }, '続きを録る突き合わせの合図を積めなかった');
    });
}

/**
 * 続きの予約のDRのパス：`<番組ID>-c<予約のID>.ts`（続きの続きは、元の続きの`-c<ID>`を外して付け直す）。
 *
 * @param contentPath 元の予約のcontentPath
 * @param id 続きの予約のID
 * @returns 続きのcontentPath
 */
const continuationPath = (contentPath: string, id: number): string =>
  contentPath.replace(/(-c\d+)?\.ts$/, `-c${id}.ts`);

/**
 * 続きの鎖で、この予約の前にいくつの予約があるか（＝いままでに続きを作った回数）。
 *
 * @param db DB
 * @param reservation 予約
 * @returns 鎖の長さ（上限を超えたら打ち切る）
 */
async function resumeDepth(db: Deps['db'], reservation: Reservation): Promise<number> {
  let depth = 0;
  let id = reservation.continuesId;
  while (id !== null && depth < MAX_RESUMES + 1) {
    const [row] = await db
      .select({ continuesId: reservations.continuesId })
      .from(reservations)
      .where(eq(reservations.id, id));
    depth += 1;
    id = row?.continuesId ?? null;
  }
  return depth;
}

/**
 * 録画が途切れた予約の扱い（docs/design/reservation.md §3.2）。放送がまだ1分以上残っていれば、録れた分を取り込んで続きを別の録画として録る。
 * 録れた分がなければ、同じ行を開始に失敗した状態に戻し、今の録り直し（retryStart）に乗せる。
 * 放送がもう終わる（残り1分以下）か、続きが上限なら、録れた分を取り込んで結果を決める。
 * 番組情報（programs）の終わりもまだ先のときだけ途切れと見て（Bだけが知っている短縮と見分けるため）、
 * 続きのためにBのfinishedの予約を消す。
 *
 * @param deps coordinatorの依存
 * @param reservation 途切れた予約
 * @param summary 結果を数える入れ物
 * @param finishedBroadcastId Bがfinishedにした予約のとき、その放送の番号（Bの番組ID）
 */
async function settleInterrupted(
  deps: Deps,
  reservation: Reservation,
  summary: ReservationSyncSummary,
  finishedBroadcastId?: number,
): Promise<void> {
  const { db, log } = deps;
  const confirmProgram = finishedBroadcastId !== undefined;
  const at = deps.now();
  let resumable = isAiring(reservation, at) && reservation.contentPath !== null;
  if (resumable && confirmProgram) {
    const [program] = await db
      .select({ endAt: programs.endAt })
      .from(programs)
      .where(eq(programs.id, reservation.programId));
    resumable =
      program !== undefined && program.endAt.getTime() - at.getTime() > RESUME_MIN_REMAIN_MS;
  }
  if (!resumable || reservation.contentPath === null) {
    await finishOne(deps, reservation, confirmProgram ? null : 'interrupted', summary);
    return;
  }
  if (finishedBroadcastId !== undefined)
    await deps.clientB?.deleteRecordingSchedule(finishedBroadcastId);
  const size = await recordedFileSize(reserveFilePath(deps.archiveRoot, reservation.contentPath));
  if (size <= 0) {
    await dropRecordingMedia(deps, reservation.id);
    await db
      .update(reservations)
      .set({
        status: 'rescheduling',
        failedReason: 'start-recording-failed',
        externalId: null,
        recordingStartedAt: null,
        syncedAt: at,
      })
      .where(and(eq(reservations.id, reservation.id), ne(reservations.status, 'cancelled')));
    log.warn({ reservationId: reservation.id }, '録画が途切れ、録れた分がない。同じ予約で録り直す');
    await queueResumeSync(deps, reservation.id, 0);
    return;
  }
  if ((await resumeDepth(db, reservation)) >= MAX_RESUMES) {
    log.warn({ reservationId: reservation.id }, '続きを録る回数の上限なので、これ以上は録らない');
    await finishOne(deps, reservation, 'interrupted', summary);
    return;
  }
  // 録れた分（前半）をその場で取り込む。続きがあるので通知は出さない
  const outcome = await importRecording(deps, {
    reservation,
    stoppedAt: at,
    failedReason: 'interrupted',
    quiet: true,
  });
  if (outcome.kind !== 'imported') return;
  summary.imported += 1;
  summary.failed += 1;
  try {
    const next = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(reservations)
        .values({
          programId: reservation.programId,
          channelId: reservation.channelId,
          ruleId: reservation.ruleId,
          createdBy: reservation.createdBy,
          mode: reservation.mode,
          backend: reservation.backend,
          status: 'rescheduling',
          priority: reservation.priority,
          keepAfter: reservation.keepAfter,
          startAt: reservation.startAt,
          endAt: reservation.endAt,
          storageId: reservation.storageId,
          contentPath: reservation.contentPath,
          failedReason: 'start-recording-failed',
          continuesId: reservation.id,
          syncedAt: at,
        })
        .returning({ id: reservations.id });
      if (row === undefined) throw new Error('続きの予約を作れなかった');
      await tx
        .update(reservations)
        .set({ contentPath: continuationPath(reservation.contentPath ?? '', row.id) })
        .where(eq(reservations.id, row.id));
      return row;
    });
    log.warn(
      { reservationId: reservation.id, continuationId: next.id },
      '録画が途切れた。録れた分を取り込み、続きを別の録画として録る',
    );
    await queueResumeSync(deps, next.id, 0);
  } catch (error) {
    // 続きを作れなければ、前半の結果を通常の通知で知らせる
    log.error({ err: error, reservationId: reservation.id }, '続きの予約を作れなかった');
    await notifyImported(deps, reservation, outcome.mediaId, 'interrupted').catch(() => undefined);
  }
}

/**
 * 取り消した予約を録画の仕組みから消す。録画中なら止め、録れた分は取り込む。
 *
 * @param deps coordinatorの依存
 * @param reservation 取り消した予約
 * @param schedule Bの予約。なければundefined
 * @param recorders Bの録画中のrecorder
 * @param broadcastId Bの番組ID（mirakcの番組ID）
 * @param summary 結果を数える入れ物
 */
async function cancelOne(
  deps: Deps,
  reservation: Reservation,
  schedule: MirakcRecordingSchedule | undefined,
  recorders: readonly MirakcRecordingRecorder[],
  broadcastId: number,
  summary: ReservationSyncSummary,
): Promise<void> {
  const clientB = deps.clientB;
  if (clientB === undefined) return;
  const recording = recorders.some((r) => r.programId === broadcastId);
  if (schedule !== undefined && recording) {
    // 止める。stoppedが来た次の同期で（録画の仕組みがファイルを閉じたあとに）消して取り込む
    await clientB.deleteRecordingRecorder(broadcastId);
    deps.log.info({ reservationId: reservation.id }, '取り消した予約の録画を止めた');
    return;
  }
  if (schedule !== undefined) await clientB.deleteRecordingSchedule(broadcastId);
  // 再生用の行（recording_file）があれば、取り込みがその行を録画済みにする。取り込み済みなら`already`で何もしない
  if (reservation.recordingStartedAt !== null) {
    const outcome = await importRecording(deps, {
      reservation,
      stoppedAt: deps.now(),
      failedReason: null,
      cancelled: true,
    });
    if (outcome.kind === 'imported') summary.imported += 1;
  }
  await setStatus(deps.db, reservation.id, { externalId: null }, deps.now());
  summary.cancelled += 1;
  deps.log.info(
    { reservationId: reservation.id, programId: reservation.programId },
    '取り消した予約を録画の仕組みから消した',
  );
}

/**
 * 予約の番組の放送の番号（Bの番組ID）を引く。
 *
 * @param db DB
 * @param targets 予約
 * @returns 番組のIDから放送の番号への対応
 */
async function broadcastIdsOf(
  db: Deps['db'],
  targets: readonly Reservation[],
): Promise<Map<number, number>> {
  const ids = [...new Set(targets.map((r) => r.programId))];
  const result = new Map<number, number>();
  if (ids.length === 0) return result;
  const rows = await db
    .select({ id: programs.id, mirakcProgramId: programs.mirakcProgramId })
    .from(programs)
    .where(inArray(programs.id, ids));
  for (const row of rows) result.set(row.id, row.mirakcProgramId);
  return result;
}

/**
 * 突き合わせの本体。Bに届かなければ、全録の局の予約の片づけだけを行い、残りは次の回に任せる。
 *
 * @param deps coordinatorの依存
 * @returns 回ごとの件数
 */
export async function syncReservations(deps: Deps): Promise<ReservationSyncSummary> {
  const { db, log, now } = deps;
  const summary = emptySummary();
  await settleTimeshiftReservations(deps).catch((error: unknown) => {
    log.error({ err: error }, '全録の局の予約を片づけられなかった');
  });

  // 変換済みの保存先のディスクが外れているあいだは、予約の録画先のディレクトリを作らず、録れたファイルが見えないのを
  // 「録れなかった」と見なさない。この回を飛ばし、ディスクが戻ってから進める
  if (deps.storageGuard !== undefined && !(await deps.storageGuard.check('archive'))) {
    log.warn(
      '録画用のディスクが見つからないので、予約の突き合わせの回を飛ばした（変換済みの保存先）',
    );
    return summary;
  }

  const clientB = deps.clientB;
  const rows = await db
    .select()
    .from(reservations)
    .where(
      and(
        eq(reservations.backend, 'mirakc'),
        inArray(reservations.status, [
          'pending',
          'waiting_epg',
          'scheduled',
          'rescheduling',
          'recording',
          'cancelled',
        ]),
      ),
    );
  // 自分で録っている予約が取り消されたら、受信を止める（録れた分は下の取り消しの片づけが取り込む）
  for (const row of rows) {
    if (row.status === 'cancelled' && isSelfRecording(row.id)) await stopSelfRecording(row.id);
  }
  // 取り消しは、録画の仕組みから消すまで（external_idを外すまで）だけ見る
  const targets = rows.filter((r) => r.status !== 'cancelled' || r.externalId !== null);
  if (targets.length === 0) return summary;
  if (clientB === undefined) {
    log.warn(
      { count: targets.length },
      '予約・視聴用の録画の仕組み（MIRAKC_B_URL）がないので、予約を登録できない',
    );
    return { ...summary, backendDown: true };
  }

  let schedules: MirakcRecordingSchedule[];
  let recorders: MirakcRecordingRecorder[];
  try {
    [schedules, recorders] = await Promise.all([
      clientB.getRecordingSchedules(),
      clientB.getRecordingRecorders(),
    ]);
  } catch (error) {
    log.warn(
      { reason: reasonOf(error) },
      '予約・視聴用の録画の仕組みが応えない。予約の同期は次の回に',
    );
    return { ...summary, backendDown: true };
  }
  // Bとのやり取りは放送の番号（mirakcの番組ID）で行う。予約の行が指す番組の番号（Miruneが振る）とは別（docs/design/program-identity.md §5）
  const broadcastIds = await broadcastIdsOf(db, targets);
  const byProgram = new Map(schedules.map((s) => [s.program.id, s]));
  const at = now();

  for (const original of targets) {
    let reservation = original;
    try {
      const broadcastId = broadcastIds.get(reservation.programId) ?? reservation.programId;
      const schedule = byProgram.get(broadcastId);
      if (reservation.status === 'cancelled') {
        await cancelOne(deps, reservation, schedule, recorders, broadcastId, summary);
        continue;
      }
      // 自分で録っている間は、Bの番組情報にその番組が現れても登録しない（二重に録らない）
      if (isSelfRecording(reservation.id)) continue;
      if (reservation.status === 'pending' || reservation.status === 'waiting_epg') {
        if (schedule === undefined) reservation = await followProgramTimes(deps, reservation);
        if (schedule !== undefined && reservationIdFromTags(schedule.tags) === reservation.id) {
          // 前の回に登録できていた（登録の応答を落とした）
          await setStatus(
            db,
            reservation.id,
            {
              status: statusFromScheduleState(schedule.state),
              externalId: String(broadcastId),
            },
            at,
          );
          continue;
        }
        if (schedule !== undefined) {
          await failReservation(deps, reservation, 'foreign-schedule');
          summary.failed += 1;
          continue;
        }
        await registerOne(deps, reservation, broadcastId, summary);
        continue;
      }
      // scheduled／rescheduling／recording
      if (schedule === undefined) {
        if (reservation.startAt.getTime() > at.getTime()) {
          // Bの再起動でschedules.jsonが壊れた、15時間の期限で消えた：開始前なら登録し直す
          await setStatus(db, reservation.id, { status: 'pending', externalId: null }, at);
          await registerOne(deps, { ...reservation, status: 'pending' }, broadcastId, summary);
          continue;
        }
        if (isRetryingStart(reservation)) {
          // 開始に失敗して録り直しを待っている：放送中なら「今すぐ録る」をもう一度、終わっていれば結果を決める
          if (isAiring(reservation, at)) await retryStart(deps, reservation, broadcastId, summary);
          else await finishOne(deps, reservation, 'start-recording-failed', summary);
          continue;
        }
        // 開始後に消えた（workerの再起動で自分で録っていた受信が切れた場合も）：放送中なら続きを録り、
        // 終わっていればファイルがあれば録れた分を取り込み、なければ途切れた
        await settleInterrupted(deps, reservation, summary);
        continue;
      }
      reservation = await followScheduleTimes(deps, reservation, schedule);
      const recorder = recorders.find((r) => r.programId === broadcastId);
      switch (schedule.state) {
        case 'scheduled':
        case 'tracking':
        case 'rescheduling': {
          const status = statusFromScheduleState(schedule.state);
          if (reservation.status !== status) await setStatus(db, reservation.id, { status }, at);
          break;
        }
        case 'recording':
          if (recorder !== undefined) {
            await markRecording(deps, reservation, recorder, summary);
          } else {
            // 録画の仕組みの再起動で途切れた予約は、recordingのまま残り、recorderはない（docs/design/reservation.md §13.1の1）。
            // 消して、ファイルがあれば録れた分を取り込む
            await clientB.deleteRecordingSchedule(broadcastId);
            await settleInterrupted(deps, reservation, summary);
          }
          break;
        case 'finished':
          // finishedでも途中で止まった録画がある（チューナーを奪われた。docs/design/reservation.md §13.1の2）。放送の残りが1分以上あり、
          // 番組情報の終わりもまだ先なら途切れと見て、続きを録る（Bだけが知る短縮を途切れと誤らない）。
          // そうでなければ取り込みの判定で途中までかを決める
          await settleInterrupted(deps, reservation, summary, broadcastId);
          break;
        case 'failed': {
          const reason = schedule.failedReason?.type ?? 'pipeline-error';
          if (!isTerminalFailure(reason)) {
            if (reservation.status !== 'rescheduling') {
              await setStatus(db, reservation.id, { status: 'rescheduling' }, at);
            }
            break;
          }
          // 開始に失敗した予約は、番組がまだ放送中なら、空きができたときに途中からでも録る（docs/design/reservation.md §3.2の7）。
          // 録画の仕組みは空きが出ても録り直さないので、失敗した予約を消して「今すぐ録る」を頼む
          if (reason === 'start-recording-failed' && isAiring(reservation, at)) {
            await clientB.deleteRecordingSchedule(broadcastId);
            await retryStart(deps, reservation, broadcastId, summary);
            break;
          }
          await finishOne(deps, reservation, reason, summary);
          break;
        }
      }
    } catch (error) {
      log.error(
        { err: error, reservationId: reservation.id, programId: reservation.programId },
        '予約の同期に失敗した',
      );
    }
  }

  // Bにあって、Miruneの予約と結びつかないもの（タグがなければほかのツールのもの。触らない）
  for (const schedule of schedules) {
    const id = reservationIdFromTags(schedule.tags);
    if (id === null || rows.some((r) => r.id === id)) continue;
    log.debug(
      { programId: schedule.program.id, reservationId: id, state: schedule.state },
      '録画の仕組みにある予約が、Miruneの有効な予約に結びつかない（放置）',
    );
  }

  // 重なりの計算（時刻の追従・登録・取り消しで変わる）。足りなくなった予約にはフラグと通知
  await recomputeConflicts(deps).catch((error: unknown) => {
    log.error({ err: error }, '予約の重なりを計算し直せなかった');
  });

  const changed =
    summary.registered + summary.recording + summary.imported + summary.failed + summary.cancelled;
  log[changed > 0 ? 'info' : 'debug']({ ...summary }, '予約を突き合わせた');
  return summary;
}
