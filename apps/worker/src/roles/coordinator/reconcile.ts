/**
 * 録画の突き合わせ（reconcileキュー）。mirakc Aのrecords APIを読み、recordings・programs・program_media（放送画質）を
 * 作り直し、終わった記録に変換の行がなければ変換を決めて積む。消えた記録は上書き済み（overwritten）にする。
 * あわせて、変換・字幕・文字起こし・テロップ・CM解析など、記録に付く後続のジョブをキューと合わせる。
 *
 * キューは`reconcile`、ペイロードは`@mirune/shared/queue`の`reconcilePayloadSchema`（`recorder`がnullなら全recorder）。
 * ジョブを積むのは、定期の処理（5分ごと）、録画の開始・終了のイベント、jobs-mirrorなどのcoordinator内の処理。
 * 何度呼んでも同じ結果になる（冪等）ように、行は一意のキーで書き、変わらないものは書かない。
 *
 * @see docs/design/skeleton.md §4.2
 * @module
 */
import { and, asc, desc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  channels,
  encodeProfiles,
  keeps,
  programMedia,
  programs,
  qualityRules,
  readSetting,
  recordings,
  ensureTimeshiftRecording,
  refreshKeepCopyStates,
  storages,
  upsertBroadcastPrograms,
} from '@mirune/shared/db';
import {
  type ConvertSkipReason,
  UNNAMED_PROGRAM_NAME,
  decideConversion,
  estimateOverwriteAtMs,
  measureGbPerHour,
  observeRingSpanMs,
} from '@mirune/shared/domain';
import type { MirakcTimeshiftRecord } from '@mirune/shared/mirakc';
import { type ProfileSnapshot, profileSnapshotSchema, redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';
import {
  cancelStaleConverts,
  enqueueConvert,
  isRingSource,
  loadConvertContext,
  requeueChangedDecisions,
  reviveStoreWithdrawals,
  requeueDetachedFailures,
  requeueOrphanedConversions,
  syncQueuedJobs,
} from './convert-jobs';
import { syncCaptionExtracts } from './caption-extract';
import { syncTelops } from './telop';
import { syncTranscribes } from './transcribe';
import { syncCmDetections } from './cm-detect';
import { sweepCmLogos } from './cm-logo-cleanup';
import { retryLostCmLogoChecks, sweepStalledCmLogoChecks } from './cm-logos';
import { detachVanishedRecords, serviceIdOfRecorder } from './detached';
import { notifyKeepCopyChanges, repairCopiedMedia } from './keep-copy';
import { isPartialRecord } from './partial-record';
import {
  fillMissingProgramInfo,
  fillsMissingProgramInfo,
  programInfoMissing,
  programInfoValues,
} from './program-info';
import { settleTimeshiftReservations } from './reservations/timeshift';
import { programGenres } from './rules';

/** 局（channels）の行 */
type Channel = typeof channels.$inferSelect;

/** 1つのrecorderの突き合わせの結果 */
export interface ReconcileSummary {
  /** recorderの名前（`ch_<サービス ID>`） */
  recorder: string;
  /** records APIが返した記録の数 */
  records: number;
  /** この回に上書き済みにした記録の数 */
  overwritten: number;
  /** この回に作った変換の行の数 */
  queued: number;
}

/**
 * 1つのrecorderの突き合わせ（docs/design/skeleton.md §4.2）。何度呼んでも同じ結果になる：
 * records APIを読み、broadcastの行を作り直し、消えた記録をoverwrittenにし、
 * 終わった記録（recording: false）に変換の行がなければ決めて投入する。
 * 記録ごとに処理するので、再起動で1番組が複数の記録に分かれても、それぞれが1つの変換になる。
 *
 * @param deps coordinatorの依存
 * @param recorderName 突き合わせるrecorderの名前
 * @returns 記録の数、上書き済みにした数、変換を積んだ数
 */
export async function reconcileRecorder(
  deps: Deps,
  recorderName: string,
): Promise<ReconcileSummary> {
  const { db, client, log } = deps;
  const summary: ReconcileSummary = {
    recorder: recorderName,
    records: 0,
    overwritten: 0,
    queued: 0,
  };

  const recorder = await client.getTimeshiftRecorder(recorderName);
  const [channel] = await db
    .select()
    .from(channels)
    .where(eq(channels.mirakcServiceId, recorder.service.id));
  if (channel === undefined) {
    log.warn(
      { recorder: recorderName, serviceId: recorder.service.id },
      '登録のない局のrecorderを飛ばした',
    );
    return summary;
  }

  const records = await client.getRecords(recorderName);
  summary.records = records.length;
  await updateMeasuredRate(deps, channel, records);
  // 測ったリングの保持の幅（なければring_daysの固定。docs/design/retention.md §3.4）
  const observedSpanMs = await deps.redis
    .get(redisKeys.ringSpan(recorderName))
    .then((value) => (value === null ? null : Number(value)))
    .catch(() => null);
  const trustGone = await trustRecordList(deps, recorderName, recorder.numRecords, records.length);
  const overwrittenPrograms = await db.transaction(async (tx) => {
    const stored = await loadStoredBroadcasts(tx, recorderName, records);
    for (const record of records) {
      await upsertBroadcast(
        tx,
        recorderName,
        channel,
        record,
        observedSpanMs,
        stored.get(record.id),
      );
    }

    if (!trustGone) return [];
    // 前にあって今ない記録は、リングに上書きされた
    const live = records.map((record) => record.id);
    const notLive = tx
      .select({ id: recordings.id })
      .from(recordings)
      .where(
        and(
          eq(recordings.mirakcRecorder, recorderName),
          live.length > 0 ? notInArray(recordings.mirakcRecordId, live) : undefined,
        ),
      );
    const gone = await tx
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(
        and(
          eq(programMedia.kind, 'broadcast'),
          inArray(programMedia.recordingId, notLive),
          inArray(programMedia.status, ['recording', 'available']),
        ),
      )
      .returning({
        id: programMedia.id,
        programId: programMedia.programId,
        recordedTo: programMedia.recordedTo,
      });
    summary.overwritten = gone.length;
    return gone;
  });
  // 消えた記録の終わりからの経過で、リングの保持の幅を測り直す（次の突き合わせから、上書きの見込みに使う）
  const measured = observeRingSpanMs(
    overwrittenPrograms.flatMap((row) =>
      row.recordedTo === null ? [] : [row.recordedTo.getTime()],
    ),
    Date.now(),
    Number(channel.ringDays),
  );
  if (measured !== null) {
    await deps.redis
      .set(redisKeys.ringSpan(recorderName), String(Math.round(measured)), 'EX', 7 * 86_400)
      .catch(() => undefined);
  }
  // 残した番組の放送画質が、コピーする前に上書きされていたら「残せなかった」に変わる
  await notifyKeepCopyChanges(
    deps,
    await refreshKeepCopyStates(
      db,
      overwrittenPrograms.map((row) => row.programId),
    ),
  );

  // 全録している局の番組の予約は、放送が終わったら「残す」（docs/design/reservation.md §3.5）。
  // 変換の判定（残す時間帯の外でも変換する）の前に残す
  await settleTimeshiftReservations(deps).catch((error: unknown) => {
    log.error({ err: error }, '全録の局の予約を片づけられなかった');
  });

  summary.queued = await queueFinishedRecords(deps, recorderName, channel);
  // 何か変わったときだけinfo（5分ごとの定期実行で何も変わらないときはdebug）
  const changed = summary.queued > 0 || summary.overwritten > 0;
  log[changed ? 'info' : 'debug']({ ...summary }, '突き合わせた');
  return summary;
}

/** 記録の一覧が0件のまま、これだけ続いたら、リングが本当に空になったとみなす */
export const EMPTY_RING_CONFIRM_MS = 10 * 60_000;

/**
 * 一覧にない記録を「上書きされた」とみなしてよいか。0件の応答は、mirakcの起動の直後など一時的なものでありうるので、
 * recorder自身が記録を持つと言っている間と、0件が EMPTY_RING_CONFIRM_MS 続くまでは信じない
 */
/**
 * 一覧にない記録を「上書きされた」とみなしてよいか。
 *
 * @param deps coordinatorの依存
 * @param recorderName recorderの名前
 * @param numRecords recorder自身が持つと言っている記録の数
 * @param listed records APIが返した記録の数
 * @returns 一覧を信じてよければtrue
 */
async function trustRecordList(
  deps: Deps,
  recorderName: string,
  numRecords: number,
  listed: number,
): Promise<boolean> {
  const key = redisKeys.recorderEmptySince(recorderName);
  if (listed > 0) {
    await deps.redis.del(key).catch(() => undefined);
    return true;
  }
  if (numRecords > 0) return false;
  const nowMs = deps.now().getTime();
  try {
    await deps.redis.set(key, String(nowMs), 'EX', 86_400, 'NX');
    const since = await deps.redis.get(key);
    if (since !== null && nowMs - Number(since) >= EMPTY_RING_CONFIRM_MS) return true;
  } catch (error) {
    deps.log.warn({ err: error, recorder: recorderName }, '記録が0件の続きを確かめられなかった');
  }
  deps.log.info({ recorder: recorderName }, '記録が0件なので、続くまで上書きとはみなさない');
  return false;
}

/** DBのトランザクション */
type Tx = Parameters<Parameters<Deps['db']['transaction']>[0]>[0];

/** 実測がこれだけ変わったときだけ書き直す（番組ごとのビットレートの揺れで、毎回は書かない） */
const RATE_CHANGE = 0.03;

/**
 * 局の放送画質の1時間あたりの大きさを、全録の記録から測って残す。容量の見積もりと、新しく作るリング・残す日数を変えた
 * リングの大きさに使う（局によってビットレートが2倍ほど違い、地デジの換算値では残す日数がずれるため）。
 *
 * @param deps coordinatorの依存
 * @param channel 対象の局
 * @param records 全録の記録の一覧
 */
async function updateMeasuredRate(
  deps: Deps,
  channel: Channel,
  records: readonly MirakcTimeshiftRecord[],
): Promise<void> {
  const rate = measureGbPerHour(records);
  if (rate === null) return;
  const current = channel.measuredGbPerHour === null ? null : Number(channel.measuredGbPerHour);
  if (current !== null && Math.abs(rate - current) < current * RATE_CHANGE) return;
  await deps.db
    .update(channels)
    .set({ measuredGbPerHour: rate.toFixed(2) })
    .where(eq(channels.id, channel.id));
}

/** 延長とみなす最小の差。記録の終わりの数秒のずれでは、番組の時刻を書き換えない */
const EXTENSION_MIN_MS = 60_000;

/**
 * 終わった記録の終わりが番組の終わりを超えていれば、番組の終わりと長さを記録の終わりまで延ばす（docs/design/retention.md §10）。
 *
 * @param recordedTo 記録の終わりの時刻
 * @returns 番組の`end_at`と`duration_ms`に書くSQLの式
 */
function extendedEnd(recordedTo: Date) {
  const to = recordedTo.toISOString();
  const end = sql`case when ${to}::timestamptz > ${programs.endAt} + interval '60 seconds'
    then ${to}::timestamptz else ${programs.endAt} end`;
  return {
    endAt: end,
    durationMs: sql`(extract(epoch from (${end} - ${programs.startAt})) * 1000)::integer`,
  };
}

/** 録画の1つの種類（放送画質・変換済み）の行 */
type Media = typeof programMedia.$inferSelect;

/** {@link upsertBroadcast}が書くかどうかを決めるための、今の行の値 */
interface StoredBroadcast extends Pick<
  Media,
  | 'status'
  | 'deletedAt'
  | 'sizeBytes'
  | 'durationMs'
  | 'recordedTo'
  | 'isPartial'
  | 'estimatedOverwriteAt'
> {
  /** 番組の終わりの時刻 */
  endAt: Date;
  /** 時刻がミリ秒の細かさに収まっているか（収まらなければ比べずに書く） */
  exactMs: boolean;
  /** 番組の長さが、開始から終わりまでと一致しているか */
  durationMatchesEnd: boolean;
  /** 番組情報の項目ごとに、今の行が空か */
  missing: Parameters<typeof fillsMissingProgramInfo>[0];
}

/**
 * 終わった記録の、今の録画・放送画質・番組の行（upsertBroadcastが書くかどうかを決める値）。
 * 1回の突き合わせで1度に読み、記録ごとの読み書きを、値が変わる記録だけにする。
 *
 * @param tx トランザクション
 * @param recorder recorderの名前
 * @param records 全録の記録の一覧
 * @returns mirakcの記録のIDごとの、今の行の値
 */
async function loadStoredBroadcasts(
  tx: Tx,
  recorder: string,
  records: readonly MirakcTimeshiftRecord[],
): Promise<Map<number, StoredBroadcast>> {
  const ids = records.filter((record) => !record.recording).map((record) => record.id);
  if (ids.length === 0) return new Map<number, StoredBroadcast>();
  const rows = await tx
    .select({
      recordId: recordings.mirakcRecordId,
      status: programMedia.status,
      deletedAt: programMedia.deletedAt,
      sizeBytes: programMedia.sizeBytes,
      durationMs: programMedia.durationMs,
      recordedTo: programMedia.recordedTo,
      isPartial: programMedia.isPartial,
      estimatedOverwriteAt: programMedia.estimatedOverwriteAt,
      endAt: programs.endAt,
      // 読んだ時刻はミリ秒までなので、それより細かい値の行は比べずに書く側へ回す
      exactMs: sql<boolean>`coalesce(
        date_trunc('milliseconds', ${programMedia.recordedTo}) = ${programMedia.recordedTo}
        and date_trunc('milliseconds', ${programMedia.estimatedOverwriteAt}) = ${programMedia.estimatedOverwriteAt}
        and date_trunc('milliseconds', ${programs.endAt}) = ${programs.endAt}, false)`,
      // extendedEndが終わりを変えないときに書く長さと、今の長さが同じか
      durationMatchesEnd: sql<boolean>`${programs.durationMs} = (extract(epoch from (${programs.endAt} - ${programs.startAt})) * 1000)::integer`,
      missing: programInfoMissing,
    })
    .from(recordings)
    .innerJoin(
      programMedia,
      and(eq(programMedia.recordingId, recordings.id), eq(programMedia.kind, 'broadcast')),
    )
    .innerJoin(programs, eq(programs.id, recordings.programId))
    .where(and(eq(recordings.mirakcRecorder, recorder), inArray(recordings.mirakcRecordId, ids)));
  return new Map(
    rows.flatMap(({ recordId, ...row }) => (recordId === null ? [] : [[recordId, row] as const])),
  );
}

/**
 * upsertBroadcastが何も書かないか（番組の行のonMatchと、放送画質の行のsetWhereがどちらも偽になる）。
 * 録画中の記録と、読んだ行がない記録は、いつも書く側へ回す。
 *
 * @param stored 今の行の値。読んだ行がなければundefined
 * @param record mirakcの記録
 * @param next 書こうとしている値（記録の終わり、途中までか、上書きの見込み、番組情報）
 * @returns 書いても変わらないならtrue
 */
function writesNothing(
  stored: StoredBroadcast | undefined,
  record: MirakcTimeshiftRecord,
  next: {
    recordedTo: Date;
    isPartial: boolean;
    overwriteAt: Date;
    info: ReturnType<typeof programInfoValues>;
  },
): boolean {
  if (stored === undefined || record.recording || !stored.exactMs) return false;
  // 番組の行：空の項目を埋める、延長した終わりと長さ
  if (fillsMissingProgramInfo(stored.missing, next.info)) return false;
  if (next.recordedTo.getTime() > stored.endAt.getTime() + EXTENSION_MIN_MS) return false;
  if (!stored.durationMatchesEnd) return false;
  // 放送画質の行：コピー済みは書かない。detachedは状態を保ち、ほかは削除のマーカーのないavailableになる
  if (stored.status === 'copied') return true;
  if (stored.status === 'available' ? stored.deletedAt !== null : stored.status !== 'detached') {
    return false;
  }
  return (
    stored.sizeBytes === record.size &&
    stored.durationMs === record.duration &&
    stored.recordedTo?.getTime() === next.recordedTo.getTime() &&
    stored.isPartial === next.isPartial &&
    stored.estimatedOverwriteAt?.getTime() === next.overwriteAt.getTime()
  );
}

async function upsertBroadcast(
  tx: Tx,
  recorder: string,
  channel: Channel,
  record: MirakcTimeshiftRecord,
  observedSpanMs: number | null,
  stored: StoredBroadcast | undefined,
): Promise<void> {
  const program = record.program;
  const recordedFrom = new Date(record.startTime);
  const recordedTo = new Date(record.startTime + record.duration);
  // 開始や長さが未定の番組は、記録の開始と長さで代える
  const programStartMs = program.startAt ?? record.startTime;
  const programDurationMs = program.duration ?? record.duration;
  const programStart = new Date(programStartMs);
  const plannedEnd = programStartMs + programDurationMs;
  // 新しく作る行も、延長した記録なら記録の終わりまでにする（既存の行はonMatchで延ばす）
  const extended = !record.recording && recordedTo.getTime() > plannedEnd + EXTENSION_MIN_MS;
  const programEnd = new Date(extended ? recordedTo.getTime() : plannedEnd);
  const isPartial = isPartialRecord({
    recordStartMs: record.startTime,
    recordEndMs: recordedTo.getTime(),
    programStartMs,
    programEndMs: programEnd.getTime(),
    recording: record.recording,
  });
  const overwriteAt = new Date(
    estimateOverwriteAtMs({
      recordStartMs: record.startTime,
      observedSpanMs,
      ringDays: Number(channel.ringDays),
    }),
  );
  const info = programInfoValues(program);
  if (writesNothing(stored, record, { recordedTo, isPartial, overwriteAt, info })) return;

  // 記録に残る番組情報（放送時点のもの）も入れる。今ある行は、空の項目だけを埋める（EPGの取り込みの値を優先）。
  // その記録の録画の行がすでにあれば、その番組を使う。なければ、記録の番組を決まりの1（開始の差24時間未満）に当て、
  // 当たらなければ行を足す。決まりの2は使わない（古い記録を、同じ番号の先の番組に当てないため。docs/design/program-identity.md §3.3）
  const [existing] = await tx
    .select({ programId: recordings.programId })
    .from(recordings)
    .where(and(eq(recordings.mirakcRecorder, recorder), eq(recordings.mirakcRecordId, record.id)));
  const [programId] = await upsertBroadcastPrograms(
    tx,
    channel.id,
    [
      {
        mirakcProgramId: program.id,
        ...(existing === undefined ? {} : { existingProgramId: existing.programId }),
        values: {
          eventId: program.eventId,
          startAt: programStart,
          endAt: programEnd,
          durationMs: programEnd.getTime() - programStartMs,
          name: program.name ?? UNNAMED_PROGRAM_NAME,
          ...info,
        },
      },
    ],
    {
      now: new Date(),
      allowUnfinished: false,
      // 録画が予定の終わりを超えて続いたら（延長）、番組の終わりを録画の実際の終わりに合わせる
      onMatch: record.recording
        ? fillMissingProgramInfo
        : { ...fillMissingProgramInfo, ...extendedEnd(recordedTo) },
    },
  );
  if (programId === undefined) throw new Error('番組の行を作れなかった');

  // 録画の1回分（記録ごとに1行）。すでにあればそれを使う
  const recordingId = await ensureTimeshiftRecording(tx, {
    programId,
    recorder,
    recordId: record.id,
    recordedFrom,
  });
  const values = {
    // 上書きで頭が切り詰められると、記録の開始時刻が進む（コピー済みの行は、確定した値のまま。下のsetWhere）
    recordedFrom,
    sizeBytes: record.size,
    durationMs: record.duration,
    recordedTo,
    isPartial,
    estimatedOverwriteAt: overwriteAt,
  };
  // コピー済み（copied）と、全録から外した局のリングにある状態（detached）は戻さない
  const nextStatus = sql`case when ${programMedia.status} in ('copied', 'detached') then ${programMedia.status}
    else ${record.recording ? 'recording' : 'available'} end`;
  // コピーを削除した（deleted_atが入った）あとでも、リングにまだ記録があれば、また再生できる状態に戻る
  const nextDeletedAt = sql`case when ${programMedia.status} in ('copied', 'detached') then ${programMedia.deletedAt}
    else null end`;
  await tx
    .insert(programMedia)
    .values({
      programId,
      recordingId,
      kind: 'broadcast',
      status: record.recording ? 'recording' : 'available',
      ...values,
    })
    .onConflictDoUpdate({
      // 録画1つにDRと変換済みが1つずつ（unique(recording_id, kind)）
      target: [programMedia.recordingId, programMedia.kind],
      // コピー済み（copied）の行は、確定した値（コピーしたファイルの大きさと、記録の長さ）を保つ。
      // リングは上書きが進むと、古い記録の頭から削られて記録が小さくなる（mirakcのsize・duration・startTimeが縮む）。
      // その縮んだ値でコピー済みの行を書き換えると、再生の全長や削除で空く量が狂う
      // 値が変わらない行は書かない（終わった記録は、突き合わせのたびに同じ値になる）
      setWhere: sql`${programMedia.status} <> 'copied' and (
        ${programMedia.sizeBytes}, ${programMedia.durationMs}, ${programMedia.recordedTo}, ${programMedia.isPartial},
        ${programMedia.estimatedOverwriteAt}, ${programMedia.status}, ${programMedia.deletedAt}
      ) is distinct from (
        ${values.sizeBytes}::bigint, ${values.durationMs}::integer, ${values.recordedTo.toISOString()}::timestamptz, ${values.isPartial}::boolean,
        ${values.estimatedOverwriteAt.toISOString()}::timestamptz, ${nextStatus}, ${nextDeletedAt}
      )`,
      set: {
        ...values,
        status: nextStatus,
        deletedAt: nextDeletedAt,
      },
    });
}

/**
 * 変換しないと決めた理由を、放送画質の行に残す（変換の行ができたらnullに戻す）。あとから「変換が間に合わずに消えた番組」を
 * 数えるとき、その番組が変換の対象だったかを判定するため（docs/design/recording-report.md §3.3）。
 * 変わらないときは書かない。書けなくても変換の流れは止めない。
 *
 * @param deps coordinatorの依存
 * @param media 放送画質の行のIDと、今の「変換しない理由」
 * @param reason 新しい理由。変換の行ができたらnull
 */
async function setSkipReason(
  deps: Deps,
  media: Pick<
    typeof programMedia.$inferSelect,
    'id' | 'convertSkipReason' | 'storeCopy' | 'fallbackCopyAt'
  >,
  reason: ConvertSkipReason | null,
): Promise<void> {
  if (media.convertSkipReason === reason) return;
  // DRのまま残す番組でなくなったら、コピーの待ちの印も外す（変換の代わりに残すDRの印は、そちらの流れが使うので残す）
  const clearStoreCopy =
    media.convertSkipReason === 'dr_store' &&
    media.storeCopy !== null &&
    media.fallbackCopyAt === null;
  try {
    await deps.db
      .update(programMedia)
      .set({ convertSkipReason: reason, ...(clearStoreCopy ? { storeCopy: null } : {}) })
      .where(eq(programMedia.id, media.id));
  } catch (error) {
    deps.log.warn({ err: error, mediaId: media.id }, '変換しない理由を記録できなかった');
  }
}

/** 変換の行がない記録と、決めるのに必要な行 */
interface PendingRecord {
  media: typeof programMedia.$inferSelect;
  recording: typeof recordings.$inferSelect;
  program: typeof programs.$inferSelect;
  /** 残す対象なら番組のID、そうでなければnull */
  kept: number | null;
}

/**
 * 終わった記録のうち、変換の行がないものを決めて投入する。
 *
 * @param deps coordinatorの依存
 * @param recorder recorderの名前
 * @param channel 対象の局
 * @returns 作った行の数
 */
async function queueFinishedRecords(
  deps: Deps,
  recorder: string,
  channel: Channel,
): Promise<number> {
  const { db } = deps;
  const converted = alias(programMedia, 'converted');
  const pending = await db
    .select({
      media: programMedia,
      recording: recordings,
      program: programs,
      kept: keeps.programId,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .leftJoin(keeps, eq(keeps.programId, programs.id))
    .leftJoin(
      converted,
      and(eq(converted.kind, 'converted'), eq(converted.recordingId, programMedia.recordingId)),
    )
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        // コピー済み（copied）も、変換がまだなら変換する（コピーは変換より先に終わることがある）
        inArray(programMedia.status, ['available', 'copied']),
        eq(recordings.mirakcRecorder, recorder),
        isNull(converted.id),
      ),
    )
    .orderBy(asc(programMedia.recordedFrom));
  return queuePending(deps, recorder, channel, pending);
}

/**
 * 全録から外した局の録画（放送画質がdetached）のうち、変換の行がないものを決めて投入する（convert-ring）。
 * mirakcのrecorder一覧にない局なので、reconcileRecorderからは来ない。外した時点で終わっていなかった番組と、変換の対象なのに
 * 外す前に決められていなかった番組が対象で、決め方（残す時間帯、ルール、短すぎる記録）は全録中の記録と同じ。
 * 録画中に外して途中までになった番組（is_partial）も変換する。
 *
 * @param deps coordinatorの依存
 * @returns 作った行の数
 */
export async function queueDetachedRecords(deps: Deps): Promise<number> {
  const { db } = deps;
  const converted = alias(programMedia, 'converted');
  const pending = await db
    .select({
      media: programMedia,
      recording: recordings,
      program: programs,
      kept: keeps.programId,
      channel: channels,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(programs, eq(programMedia.programId, programs.id))
    .innerJoin(channels, eq(programs.channelId, channels.id))
    .leftJoin(keeps, eq(keeps.programId, programs.id))
    .leftJoin(
      converted,
      and(eq(converted.kind, 'converted'), eq(converted.recordingId, programMedia.recordingId)),
    )
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        eq(programMedia.status, 'detached'),
        isNull(programMedia.deletedAt),
        sql`${recordings.mirakcRecorder} is not null`,
        sql`${programMedia.path} is not null`,
        sql`${programMedia.dataPath} is not null`,
        isNull(converted.id),
      ),
    )
    // 期限（リングを削除する時期）が近いものから
    .orderBy(asc(programMedia.expiresAt), asc(programMedia.recordedFrom));
  let created = 0;
  const channelIds = [...new Set(pending.map((row) => row.channel.id))];
  for (const channelId of channelIds) {
    const rows = pending.filter((row) => row.channel.id === channelId);
    const channel = rows[0]?.channel;
    if (channel === undefined) continue;
    created += await queuePending(deps, 'detached', channel, rows);
  }
  return created;
}

/**
 * 変換の行がない記録を、変換するか決めて、変換の行を作って積む。
 *
 * @param deps coordinatorの依存
 * @param recorder recorderの名前
 * @param channel 対象の局
 * @param pending 変換の行がない記録
 * @returns 作った行の数
 */
async function queuePending(
  deps: Deps,
  recorder: string,
  channel: Channel,
  pending: readonly PendingRecord[],
): Promise<number> {
  const { db, log } = deps;
  if (pending.length === 0) return 0;

  const storeMode = await readSetting(db, 'store.mode');
  const [rules, profiles, archives] = await Promise.all([
    db.select().from(qualityRules).where(eq(qualityRules.enabled, true)),
    db.select().from(encodeProfiles).orderBy(asc(encodeProfiles.sortOrder)),
    db
      .select()
      .from(storages)
      .where(and(eq(storages.kind, 'archive'), eq(storages.enabled, true)))
      .orderBy(desc(sql`${storages.totalBytes} - ${storages.usedBytes}`), asc(storages.id)),
  ]);

  let created = 0;
  for (const { media, recording, program, kept } of pending) {
    // DRのまま残す設定でコピーした番組は、変換して残す設定に戻しても変換しない（D6）。
    // コピー中のものは最後まで行い、済めば同じ理由で変換しない（docs/design/dr-store.md §6）
    if (
      media.convertSkipReason === 'dr_store' &&
      (media.status === 'copied' || media.storeCopy === 'copying')
    )
      continue;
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
      kept: kept !== null,
      storeMode,
    });
    if (!decision.convert) {
      log.debug({ mediaId: media.id, reason: decision.reason }, '変換しない');
      await setSkipReason(deps, media, decision.reason);
      continue;
    }

    // 保存先は投入のときに、空きが最も多い変換版の保存先に決める（設計D4）
    const target = archives[0];
    if (target === undefined) {
      log.warn(
        { mediaId: media.id },
        '変換版の保存先（archive）が登録されていないので、変換を積めない',
      );
      await setSkipReason(deps, media, 'no_archive');
      continue;
    }
    const profile = profiles.find((p) => p.id === decision.profileId);
    if (profile === undefined) continue;
    const snapshot: ProfileSnapshot = profileSnapshotSchema.parse({
      id: profile.id,
      name: profile.name,
      fpsMode: profile.fpsMode,
      deinterlace: profile.deinterlace,
      qualityParams: profile.qualityParams,
      extraArgs: profile.extraArgs,
    });

    const [row] = await db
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
      .onConflictDoNothing()
      .returning({ id: programMedia.id });
    if (row === undefined) continue; // 同時に別の処理が作った
    created += 1;
    await setSkipReason(deps, media, null);

    const ctx = await loadConvertContext(deps, row.id);
    if (ctx === null) continue;
    try {
      const priority = await enqueueConvert(deps, ctx);
      log.info(
        {
          mediaId: row.id,
          programId: media.programId,
          recorder,
          recordId: recording.mirakcRecordId,
          quality: decision.quality,
          profile: profile.name,
          queue: isRingSource(ctx) ? 'convert-ring' : priority <= 1 ? 'convert-urgent' : 'convert',
          priority,
          isPartial: media.isPartial,
        },
        '変換を積んだ',
      );
    } catch (error) {
      // 行はqueuedのまま残るので、次の突き合わせが入れ直す
      log.error({ err: error, mediaId: row.id }, '変換のジョブを積めなかった');
    }
  }
  return created;
}

/**
 * 全recorderを突き合わせ、待ちのジョブとキューを合わせる。
 *
 * @param deps coordinatorの依存
 * @returns recorderごとの結果（失敗したrecorderは含まない）
 */
export async function reconcileAll(deps: Deps): Promise<ReconcileSummary[]> {
  // 取り消した変換を先に片づける（mirakcに届かなくても、取り消しは効かせる）
  await cancelStaleConverts(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '取り消した変換の片づけに失敗した');
  });
  const recorders = await deps.client.getTimeshiftRecorders();
  const summaries: ReconcileSummary[] = [];
  for (const recorder of recorders) {
    try {
      summaries.push(await reconcileRecorder(deps, recorder.name));
    } catch (error) {
      deps.log.error({ err: error, recorder: recorder.name }, '突き合わせに失敗した');
    }
  }
  await markVanishedRecorders(
    deps,
    recorders.map((recorder) => recorder.name),
  );
  // 全録から外した局の録画（detached）で、変換の行がないものを決めて積む（リングを元にconvert-ringへ）
  await queueDetachedRecords(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '全録から外した局の録画の変換を積めなかった');
  });
  // 外した時点で動いていて、records APIの404で失敗した変換を、リングを元に1回だけ積み直す
  await requeueDetachedFailures(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '外した局の録画の変換の積み直しに失敗した');
  });
  // 設定（ルール・変換の設定・局の既定）を保存したあと、まだ始まっていない変換を新しい値で決め直す
  await requeueChangedDecisions(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '変換待ちの決め直しに失敗した');
  });
  // 番組の残し方を「変換して残す」に戻したあと、DRのまま残す設定で取り下げた変換を変換待ちに戻す（積むのはsyncQueuedJobs）
  await reviveStoreWithdrawals(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '取り下げた変換を変換待ちに戻せなかった');
  });
  // コピー済みの行の大きさ・長さの食い違いを直す
  await repairCopiedMedia(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, 'コピー済みの放送画質の大きさ・長さの修復に失敗した');
  });
  // 変換中のまま生きているジョブがなくなった行を、待ちに戻す（積み直しは次のsyncQueuedJobs）
  await requeueOrphanedConversions(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '取り残された変換の見回りに失敗した');
  });
  await syncQueuedJobs(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '待ちの変換とキューを合わせられなかった');
  });
  // CMの位置を調べる番組（使用中のロゴのある局の、対象の番組）を積み、待ちを片づける
  await syncCmDetections(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, 'CMの位置を調べる番組を積めなかった');
  });
  // 字幕を取り出す録画（選んだジャンルの、変換済みとファイルで残るDR）を積み、外したジャンルの字幕を片づける
  await syncCaptionExtracts(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '字幕を取り出す録画を積めなかった');
  });
  // 音声を文字起こしする録画を積む（字幕の取り出しが決まってから）。外したジャンルと、オフの待ちを片づける
  await syncTranscribes(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '文字起こしする録画を積めなかった');
  });
  // テロップを読む録画を積む（文字起こしの待ちが空のときのみ）。外したジャンルと、オフの待ちを片づける
  await syncTelops(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, 'テロップを読む録画を積めなかった');
  });
  // 消したロゴ・古い世代のロゴの画像と行を片づける（docs/design/cm-detection.md §4.8）
  await sweepCmLogos(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, 'ロゴの画像の片づけに失敗した');
  });
  // 確かめ中のまま確かめのジョブがなくなったロゴを、今ある結果で終わらせる（docs/design/cm-detection.md §4.7）
  await sweepStalledCmLogoChecks(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '止まったロゴの確かめを終わらせられなかった');
  });
  // 録画が読めなくなって足りないまま終わったロゴの確かめを、読める録画で選び直す（docs/design/cm-detection.md §4.25）
  await retryLostCmLogoChecks(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '読めなくなった録画の代わりにロゴを確かめ直せなかった');
  });
  return summaries;
}

/**
 * 全録をやめた局（設定から外れて、mirakcのrecorder一覧にない）の放送画質は、もうmirakcから読めない。
 * mirakc Aのentrypointが移した外した局のリング（orphan/）に記録が入っていればdetachedにして、リングを直接読んで再生できる
 * ようにする（期間が過ぎたらretentionが削除する）。入っていなければ（リングを見られない構成を含む）上書き済みにする
 * （残すと、再生できそうに見えて、切り出しに失敗する）。
 * コピー済み（copied）はarchiveにあるので変えない。recorderが戻れば、突き合わせが行を作り直す。
 *
 * @param deps coordinatorの依存
 * @param names mirakcに今あるrecorderの名前
 */
async function markVanishedRecorders(deps: Deps, names: string[]): Promise<void> {
  const { db, log } = deps;
  const vanished = await db
    .select({
      mediaId: programMedia.id,
      programId: programMedia.programId,
      recorder: recordings.mirakcRecorder,
      recordId: recordings.mirakcRecordId,
      status: programMedia.status,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .where(
      and(
        eq(programMedia.kind, 'broadcast'),
        inArray(programMedia.status, ['recording', 'available']),
        sql`${recordings.mirakcRecorder} is not null`,
        names.length > 0 ? notInArray(recordings.mirakcRecorder, names) : undefined,
      ),
    );
  if (vanished.length === 0) return;
  const candidates = vanished.flatMap((row) =>
    row.recorder === null || row.recordId === null
      ? []
      : [{ ...row, recorder: row.recorder, recordId: row.recordId }],
  );
  const summary = await detachVanishedRecords(deps, candidates);
  log.info(
    {
      count: vanished.length,
      detached: summary.detached,
      overwritten: summary.overwritten,
      recorders: [...new Set(vanished.map((row) => row.recorder))],
      services: [
        ...new Set(
          candidates.map((row) => serviceIdOfRecorder(row.recorder)).filter((id) => id !== null),
        ),
      ],
    },
    '全録をやめた局の放送画質を、全録から外した局の放送画質（読める）または上書き済みにした',
  );
}
