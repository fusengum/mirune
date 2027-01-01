/**
 * 通常の予約録画の、画面向けの読み出し。
 *
 * 登録と取り消しの本体はsharedの`db/reservations.ts`で、webとworkerの毎回予約の展開が同じ決め方を使う。
 * 予約はこのMiruneでひとつ（誰が入れたかは持たない）。ここは予約・番組・実体のテーブルを読むだけで、書き込まない。
 *
 * @see docs/design/reservation.md §3.2
 * @see docs/design/reservation.md §8.4
 * @module
 */
import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import {
  type ConflictingReservation,
  type Database,
  type ReservationMode,
  type ReservationStatus,
  activeStatuses,
  channels,
  playableMediaSql,
  previewReservation,
  programMedia,
  programs,
  reservationRules,
  reservations,
} from '@mirune/shared/db';
import { DEFER_BUSY_STATUSES, type ReserveWindow } from '@mirune/shared/domain';

export {
  type ConflictingReservation,
  type CreateReservationOptions,
  type CreateReservationResult,
  cancelReservation,
  createReservation,
} from '@mirune/shared/db';

const DAY_MS = 86_400_000;

/** 番組の詳細のカードに出す、予約の状態 */
export interface ProgramReservationCard {
  /** 予約の番号 */
  id: number;
  mode: ReservationMode;
  status: ReservationStatus;
  /** 録画できない見込みか（チューナーが足りない） */
  conflict: boolean;
  startAt: Date;
  endAt: Date;
  /** 失敗した理由。失敗していなければnull */
  failedReason: string | null;
}

/** 番組の詳細のカード・バーの「予約する」「毎回予約」に要るもの */
export interface ProgramReservationView {
  /** 有効な予約、または直近の失敗した予約（録画できなかったことを伝える）。なければnull */
  card: ProgramReservationCard | null;
  /** 新しく予約できる（放送が終わっていない。全録の局は放送前のみ） */
  canReserve: boolean;
  /** 予約したときの種類（全録している局なら全録から残す） */
  mode: ReservationMode;
  /** 番組のシリーズに付いている「毎回予約」の規則の番号。なければnull */
  seriesRuleId: number | null;
  /**
   * 予約する前の見込み（docs/design/guide.md §10.2）。予約できるチューナーで録る局の番組だけ調べる。
   * チューナーが足りない見込みなら重なる予約、足りればnull
   */
  conflicts: ConflictingReservation[] | null;
  /** 予約できない理由（受信できるチューナー・録画の仕組み・保存先がない）。押す前に知らせ、ボタンを出さない。なければnull */
  blocked: ReserveBlockedReason | null;
}

/** 予約できない理由：予約・視聴用のチューナーがない、録画の仕組みがない、保存先がない */
export type ReserveBlockedReason = 'no_reserve_tuner' | 'no_backend' | 'no_archive';

/**
 * 番組の詳細のカードに出す予約の状態を読む。有効な予約がなければ、7日以内に失敗した予約を出す（録画できなかったことが分かる）。
 *
 * @param db - DBの接続
 * @param programId - 番組の番号
 * @param now - 現在の時刻
 * @param archiveRoot - 変換済みの保存先のルート（`MIRUNE_ARCHIVE_ROOT`）。予約する前の見込みに使う
 * @returns 予約の状態。番組がなければnull
 */
export async function getProgramReservationView(
  db: Database,
  programId: number,
  now: Date,
  archiveRoot: string,
): Promise<ProgramReservationView | null> {
  const [program] = await db
    .select({
      startAt: programs.startAt,
      endAt: programs.endAt,
      seriesId: programs.seriesId,
      timeshift: channels.timeshiftEnabled,
      channelType: channels.type,
    })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programs.id, programId));
  if (program === undefined) return null;
  const [[row], [rule]] = await Promise.all([
    db
      .select()
      .from(reservations)
      .where(
        and(
          eq(reservations.programId, programId),
          inArray(reservations.status, [...activeStatuses, 'failed']),
          gte(reservations.endAt, new Date(now.getTime() - 7 * DAY_MS)),
        ),
      )
      // 有効な予約を先に、同じなら新しいものを
      .orderBy(
        sql`case when ${reservations.status} = 'failed' then 1 else 0 end`,
        desc(reservations.createdAt),
      )
      .limit(1),
    program.seriesId === null
      ? Promise.resolve([] as { id: number }[])
      : db
          .select({ id: reservationRules.id })
          .from(reservationRules)
          .where(
            and(
              eq(reservationRules.kind, 'series'),
              eq(reservationRules.seriesId, program.seriesId),
              eq(reservationRules.enabled, true),
            ),
          )
          .limit(1),
  ]);
  const mode: ReservationMode = program.timeshift ? 'timeshift' : 'tuner';
  const active = row !== undefined && (activeStatuses as string[]).includes(row.status);
  const canReserve =
    !active &&
    program.endAt.getTime() > now.getTime() &&
    (mode === 'tuner' || program.startAt.getTime() > now.getTime());
  // 全録の局はチューナーを使わないので、見込みを調べない
  const preview =
    canReserve && mode === 'tuner'
      ? await previewReservation(db, programId, { archiveRoot, now })
      : null;
  return {
    card:
      row === undefined
        ? null
        : {
            id: row.id,
            mode: row.mode,
            status: row.status,
            conflict: row.conflict,
            startAt: row.startAt,
            endAt: row.endAt,
            failedReason: row.failedReason,
          },
    canReserve,
    mode,
    seriesRuleId: rule?.id ?? null,
    conflicts: preview?.status === 'ok' ? preview.conflicts : null,
    blocked:
      preview?.status === 'no_reserve_tuner' ||
      preview?.status === 'no_backend' ||
      preview?.status === 'no_archive'
        ? preview.status
        : null,
  };
}

/**
 * 予約の番号（URL）を読む。
 *
 * @param value - URLの文字列
 * @returns 予約の番号。正の整数でなければnull
 */
export function parseReservationId(value: string): number | null {
  if (!/^\d{1,15}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** 予約の一覧の1行 */
export interface ReservationListItem {
  /** 予約の番号 */
  id: number;
  programId: number;
  programName: string;
  channelName: string;
  startAt: Date;
  endAt: Date;
  /** 番組の長さ（ミリ秒） */
  programDurationMs: number;
  mode: ReservationMode;
  status: ReservationStatus;
  /** 録画できない見込みか（チューナーが足りない） */
  conflict: boolean;
  /** 失敗した理由。失敗していなければnull */
  failedReason: string | null;
  /** 毎回予約の規則から作った予約 */
  fromRule: boolean;
  /** 録れた長さ（ミリ秒。取り込んだDRの長さ。まだなければnull） */
  recordedMs: number | null;
  /** 番組の一部だけ録れたか */
  isPartial: boolean;
  /** 「再生する」の行き先（再生できる実体の番号）。なければnull */
  watchMediaId: number | null;
  /** 残した番組（全録から残した予約は、放送後に残す） */
  kept: boolean;
  /** 途切れた録画の続きとして作った予約の、元の予約の番号（まとめる前の行のみ。まとめたあとの行は鎖の最後の予約） */
  continuesId: number | null;
  /**
   * 途中で途切れて続きを録った予約（鎖の予約を1行にまとめたもの）の、録画がない区間の合計（ミリ秒）。
   * 続きがない予約はnull（docs/design/reservation.md §8.4）
   */
  gapMs: number | null;
}

/** 予約の画面の一覧 */
export interface ReservationLists {
  /** これからの予約（有効なもの）。開始の早い順 */
  upcoming: ReservationListItem[];
  /** 最近7日の、録れなかった予約（失敗・一部だけ録れた）。開始の新しい順。うまく録れたものは録画一覧に並ぶので出さない */
  results: ReservationListItem[];
}

const RESULT_DAYS = 7;

/**
 * 録れなかった予約かを調べる。失敗、または終わったが一部だけ録れた予約が当てはまる（取り消し・結果の確認不能は含めない）。
 *
 * @param item - 調べる予約の状態と、一部だけ録れたか
 * @returns 録れなかった予約ならtrue
 */
export function isMissedReservation(
  item: Pick<ReservationListItem, 'status' | 'isPartial'>,
): boolean {
  // 続きを録った予約（鎖をまとめた行）は、録画がない区間があるので、終わっていれば録れなかった予約に含める
  return item.status === 'failed' || (item.status === 'finished' && item.isPartial);
}

/**
 * 途切れた録画の続き（continues_idの鎖）を1番組1行にまとめる。鎖の最後の予約の行に、録れた長さの合計と、
 * 録画がない区間（番組の長さから録れた長さを引いた分）を持たせる。鎖の元になった行は出さない
 *
 * @param items - 予約の行
 * @returns 続きをまとめた予約の行
 */
export function mergeContinuations(items: readonly ReservationListItem[]): ReservationListItem[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const superseded = new Set(
    items.flatMap((item) =>
      item.continuesId !== null && byId.has(item.continuesId) ? [item.continuesId] : [],
    ),
  );
  return items
    .filter((item) => !superseded.has(item.id))
    .map((item) => {
      if (item.continuesId === null) return item;
      let recorded: number | null = item.recordedMs;
      let first = item;
      for (let id = item.continuesId, n = 0; n < 20; n++) {
        const parent = byId.get(id);
        if (parent === undefined) break;
        if (parent.recordedMs !== null) recorded = (recorded ?? 0) + parent.recordedMs;
        first = parent;
        if (parent.continuesId === null) break;
        id = parent.continuesId;
      }
      return {
        ...item,
        startAt: first.startAt,
        recordedMs: recorded,
        isPartial: true,
        // 録画を削除したあとは録れた長さが分からない（削除済みの実体は結ばない）。区間は出さない
        gapMs: recorded === null ? null : Math.max(0, item.programDurationMs - recorded),
      };
    });
}

/**
 * 予約の一覧を読む。これからの予約と、最近7日に録れなかった予約を返す。
 *
 * @param db - DBの接続
 * @param now - 現在の時刻
 * @param userId - 「残した」表示を決める今のユーザー（自分が残したか、共通で残した番組）。ユーザーを決めないときはnull
 * @returns これからの予約と、録れなかった予約
 */
export async function listReservations(
  db: Database,
  now: Date,
  userId: number | null = null,
): Promise<ReservationLists> {
  const since = new Date(now.getTime() - RESULT_DAYS * DAY_MS);
  const rows = await db
    .select({
      reservation: reservations,
      programName: programs.name,
      programDurationMs: programs.durationMs,
      channelName: channels.name,
      recordedMs: programMedia.durationMs,
      isPartial: programMedia.isPartial,
      kept: sql<boolean>`exists (select 1 from keep_owners o where o.program_id = ${programs.id}
        and (o.user_id is null or o.user_id = ${userId}))`,
      watchMediaId: sql<number | null>`(
        select m.id::int from program_media m
        where m.program_id = ${programs.id} and ${playableMediaSql('m')}
        order by case when m.kind = 'converted' then 0 else 1 end, m.recorded_from nulls last, m.id
        limit 1
      )`,
    })
    .from(reservations)
    .innerJoin(programs, eq(programs.id, reservations.programId))
    .innerJoin(channels, eq(channels.id, reservations.channelId))
    .leftJoin(
      programMedia,
      and(eq(programMedia.id, reservations.mediaId), isNull(programMedia.deletedAt)),
    )
    .where(
      or(
        inArray(reservations.status, activeStatuses),
        and(
          inArray(reservations.status, ['finished', 'failed', 'cancelled', 'expired']),
          gte(reservations.endAt, since),
        ),
      ),
    )
    .orderBy(asc(reservations.startAt), asc(reservations.id));
  const rawItems: ReservationListItem[] = rows.map((row) => ({
    id: row.reservation.id,
    programId: row.reservation.programId,
    programName: row.programName,
    channelName: row.channelName,
    startAt: row.reservation.startAt,
    endAt: row.reservation.endAt,
    programDurationMs: row.programDurationMs,
    mode: row.reservation.mode,
    status: row.reservation.status,
    conflict: row.reservation.conflict,
    failedReason: row.reservation.failedReason,
    fromRule: row.reservation.ruleId !== null,
    recordedMs: row.recordedMs,
    isPartial: row.isPartial ?? false,
    watchMediaId: row.watchMediaId,
    kept: row.kept,
    continuesId: row.reservation.continuesId,
    gapMs: null,
  }));
  const items = mergeContinuations(rawItems);
  const isActive = (item: ReservationListItem) =>
    (activeStatuses as string[]).includes(item.status);
  return {
    upcoming: items.filter(isActive),
    results: items.filter((item) => !isActive(item) && isMissedReservation(item)).reverse(),
  };
}

/**
 * まだ終わっていない、チューナーで録画する予約の開始時刻を読む（予約・視聴用のチューナーが0台になる保存の前の確認に出す）。
 *
 * @param db - DBの接続
 * @param now - 現在の時刻。これより前に終わった予約は数えない
 * @returns 開始時刻のISO 8601文字列
 */
export async function loadTunerReservationStarts(
  db: Pick<Database, 'select'>,
  now: Date = new Date(),
): Promise<string[]> {
  const rows = await db
    .select({ startAt: reservations.startAt })
    .from(reservations)
    .where(
      and(
        eq(reservations.mode, 'tuner'),
        eq(reservations.backend, 'mirakc'),
        inArray(reservations.status, activeStatuses),
        gt(reservations.endAt, now),
      ),
    );
  return rows.map((r) => r.startAt.toISOString());
}

/**
 * 保存の確認の文が使う、予約・視聴用のmirakc（mirakc B）で録る予約の時間を読む。
 *
 * mirakc-configが反映を延ばす条件と同じ（`reserve-overlap.ts`）。次のメンテナンス時刻までを見られるよう26時間先まで読む。
 *
 * @param db - DBの接続、またはトランザクション
 * @param now - 現在の時刻
 * @returns 予約の開始・終了（ISO 8601）と、録画中か
 */
export async function loadReserveWindows(
  db: Database | Parameters<Parameters<Database['transaction']>[0]>[0],
  now: Date,
): Promise<ReserveWindow[]> {
  const rows = await db
    .select({
      startAt: reservations.startAt,
      endAt: reservations.endAt,
      status: reservations.status,
    })
    .from(reservations)
    .where(
      and(
        eq(reservations.backend, 'mirakc'),
        or(
          eq(reservations.status, 'recording'),
          and(
            eq(reservations.mode, 'tuner'),
            inArray(reservations.status, DEFER_BUSY_STATUSES),
            lte(reservations.startAt, new Date(now.getTime() + 26 * 3_600_000)),
            gt(reservations.endAt, now),
          ),
        ),
      ),
    )
    .orderBy(asc(reservations.startAt));
  return rows.map((r) => ({
    startAt: r.startAt.toISOString(),
    endAt: r.endAt.toISOString(),
    recording: r.status === 'recording',
  }));
}
