/**
 * 予約の登録と取り消し。
 *
 * webの「予約する」と、workerの毎回予約の規則の展開が、同じ決め方で予約の行を作る。録画の仕組みへの登録そのものは
 * coordinatorが行う（行はpending）。予約はこのMiruneでひとつで、誰が入れたかは持たない。
 *
 * @see docs/design/reservation.md §3.2
 * @see docs/design/reservation.md §3.5
 * @see docs/design/reservation.md §5
 * @see docs/design/plain-server.md §4
 * @module
 */
import { and, asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import {
  type PlanReservation,
  type ReserveTunerBand,
  RESERVATION_PRIORITY_NORMAL,
  channelDirLabel,
  checkCandidate,
  reserveContentPath,
  reserveRelPath,
  tunerChannelTypes,
} from '../domain';
import { managedTargets } from '../mirakc/config';
import type { Database } from './client';
import {
  type ReservationMode,
  activeReservationStatuses,
  channels,
  programs,
  reservations,
  storages,
  tuners,
} from './schema';
import { readSetting } from './settings';

type Queryable = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

/** 有効な予約の状態（取り消し・終了・失敗以外） */
export const activeStatuses = [...activeReservationStatuses];

/** 重なりの確認で画面に出す、既存の予約の名前と時刻 */
export interface ConflictingReservation {
  /** 予約のid */
  id: number;
  /** 番組の名前 */
  programName: string;
  /** 局の名前 */
  channelName: string;
  /** 番組の開始の時刻 */
  startAt: Date;
}

/**
 * {@link createReservation}の結果。`status`で分かれ、`created`は登録した、`conflict`はチューナーが足りない見込み、
 * それ以外は予約できない理由。
 */
export type CreateReservationResult =
  | {
      status: 'created';
      id: number;
      mode: ReservationMode;
      startAt: Date;
      /** チューナーが足りない見込みで登録した（force） */
      conflict: boolean;
    }
  /** チューナーが足りない見込み。forceで登録できる */
  | { status: 'conflict'; conflicts: ConflictingReservation[] }
  | {
      status:
        | 'not_found'
        | 'ended'
        | 'airing'
        | 'already_reserved'
        | 'no_reserve_tuner'
        | 'no_backend'
        | 'no_archive';
    };

/** {@link createReservation}の引数のオプション */
export interface CreateReservationOptions {
  /** 録ったあとに残す（自動削除の対象にしない）か。省略時はfalse */
  keepAfter?: boolean;
  /** 優先度。省略時は通常（RESERVATION_PRIORITY_NORMAL） */
  priority?: number;
  /** 毎回予約の規則から作るとき、その規則 */
  ruleId?: number;
  /** 作った人（画面から作るとき今の人。毎回予約の規則から作るとき規則の作った人）。録って残すときの持ち主。なければ共通 */
  createdBy?: number | null;
  /** チューナーが足りない見込みでも登録する（フラグを付ける） */
  force?: boolean;
  /** 変換済みの保存先のルート（MIRUNE_ARCHIVE_ROOT）。録画の仕組みのbasedirと同じ */
  archiveRoot: string;
  /** 今の時刻。省略時は現在 */
  now?: Date;
}

/**
 * 予約・視聴用のチューナーを読む。重なりの計算の入力になる。
 *
 * @param db 問い合わせ先のDB
 * @returns 予約・視聴用のチューナーの受信帯
 */
export async function loadReserveTuners(db: Queryable): Promise<ReserveTunerBand[]> {
  return db.select({ band: tuners.band }).from(tuners).where(eq(tuners.role, 'reserve'));
}

/**
 * 重なりの計算に入れる予約を読む。mirakc方式でチューナーを使う有効な予約。
 *
 * @param db 問い合わせ先のDB
 * @param from この時刻以降に終わる予約だけを読む
 * @returns 予約と、画面に出す番組・局の名前
 */
export async function loadPlanReservations(
  db: Queryable,
  from: Date,
): Promise<(PlanReservation & { programName: string; channelName: string })[]> {
  const rows = await db
    .select({
      id: reservations.id,
      startAt: reservations.startAt,
      endAt: reservations.endAt,
      priority: reservations.priority,
      transportGroup: channels.transportGroup,
      channelType: channels.type,
      programName: programs.name,
      channelName: channels.name,
    })
    .from(reservations)
    .innerJoin(channels, eq(channels.id, reservations.channelId))
    .innerJoin(programs, eq(programs.id, reservations.programId))
    .where(
      and(
        eq(reservations.mode, 'tuner'),
        eq(reservations.backend, 'mirakc'),
        inArray(reservations.status, activeStatuses),
        gte(reservations.endAt, from),
      ),
    );
  return rows;
}

/**
 * 番組を予約する。
 *
 * - 全録している局の番組は、チューナーを使わず、放送が終わったら全録の録画を残す（mode = timeshift）。放送中なら「残す」を使う
 * - それ以外の局は予約・視聴用のチューナーで録る（mode = tuner）。受けられるチューナーがなければ予約できない。
 *   重なってチューナーが足りない見込みなら`conflict`を返し、forceならフラグを付けて登録する
 *
 * 録画先は空きが最大の変換済みの保存先。
 *
 * @param db 書き込み先のDB
 * @param programId 予約する番組のid
 * @param options 予約のオプション
 * @returns 登録した予約、チューナー不足の見込み、または予約できない理由
 */
export async function createReservation(
  db: Database,
  programId: number,
  options: CreateReservationOptions,
): Promise<CreateReservationResult> {
  const prepared = await prepareReservation(db, programId, options);
  if (prepared.status !== 'ready') return prepared;
  if (prepared.conflicts !== null && options.force !== true) {
    return { status: 'conflict', conflicts: prepared.conflicts };
  }
  return insertReservation(db, prepared.values);
}

/** 予約できない理由（登録と見込みで同じ） */
type ReservationRefusal = Exclude<
  CreateReservationResult,
  { status: 'created' } | { status: 'conflict' }
>;

/**
 * 予約しようとしたときの見込み（登録はしない）。番組表の詳細で、押す前にチューナー不足などを知らせる。
 *
 * @see docs/design/guide.md §10.2
 */
export type PreviewReservationResult =
  | {
      status: 'ok';
      mode: ReservationMode;
      /** チューナーが足りない見込みなら、重なる予約。足りればnull */
      conflicts: ConflictingReservation[] | null;
    }
  | ReservationRefusal;

/**
 * 予約しようとしたときの見込みを返す。DBには書かない。
 *
 * @param db 問い合わせ先のDB
 * @param programId 予約する番組のid
 * @param options 録画先のルート、今の時刻、優先度
 * @returns 予約できるか、できないなら理由
 */
export async function previewReservation(
  db: Database,
  programId: number,
  options: Pick<CreateReservationOptions, 'archiveRoot' | 'now' | 'priority'>,
): Promise<PreviewReservationResult> {
  const prepared = await prepareReservation(db, programId, options);
  if (prepared.status !== 'ready') return prepared;
  return { status: 'ok', mode: prepared.values.mode, conflicts: prepared.conflicts };
}

type PreparedReservation =
  | {
      status: 'ready';
      values: typeof reservations.$inferInsert;
      /** チューナーが足りない見込みなら重なる予約（登録するならフラグを付ける）。足りればnull */
      conflicts: ConflictingReservation[] | null;
    }
  | ReservationRefusal;

/**
 * 予約の行の値を決める。登録と見込みで同じ決め方で、forceは見ない。
 *
 * @param db 問い合わせ先のDB
 * @param programId 予約する番組のid
 * @param options 予約のオプション
 * @returns 登録できる値、または予約できない理由
 */
async function prepareReservation(
  db: Database,
  programId: number,
  options: Omit<CreateReservationOptions, 'force'>,
): Promise<PreparedReservation> {
  const now = options.now ?? new Date();
  const [row] = await db
    .select({ program: programs, channel: channels })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programs.id, programId));
  if (row === undefined) return { status: 'not_found' };
  const { program, channel } = row;
  if (program.endAt.getTime() <= now.getTime()) return { status: 'ended' };

  const [existing] = await db
    .select({ id: reservations.id })
    .from(reservations)
    .where(and(eq(reservations.programId, programId), inArray(reservations.status, activeStatuses)))
    .limit(1);
  if (existing !== undefined) return { status: 'already_reserved' };

  const base = {
    programId,
    channelId: channel.id,
    ruleId: options.ruleId ?? null,
    createdBy: options.createdBy ?? null,
    priority: options.priority ?? RESERVATION_PRIORITY_NORMAL,
    keepAfter: options.keepAfter ?? false,
    startAt: program.startAt,
    endAt: program.endAt,
  };

  if (channel.timeshiftEnabled) {
    // 放送中の番組は全録で録れているので「残す」を使う（予約は出さない）
    if (program.startAt.getTime() <= now.getTime()) return { status: 'airing' };
    return {
      status: 'ready',
      conflicts: null,
      values: {
        ...base,
        mode: 'timeshift',
        backend: 'none',
        // 登録する相手がないので、最初から登録済み
        status: 'scheduled',
      },
    };
  }

  // 予約・視聴用の録画の仕組み（mirakc B）をこのサーバーで用意する構成か（配置パターン3・4は用意しない）
  const [pattern, manageB] = await Promise.all([
    readSetting(db, 'deployment.pattern'),
    readSetting(db, 'deployment.manage_mirakc_b'),
  ]);
  if (!managedTargets({ pattern, manageMirakcB: manageB }).includes('mirakc_b')) {
    return { status: 'no_backend' };
  }
  // 局の種類を受けられる予約・視聴用のチューナーがあるか
  const reserveTuners = await loadReserveTuners(db);
  if (!reserveTuners.some((tuner) => tunerChannelTypes(tuner).includes(channel.type))) {
    return { status: 'no_reserve_tuner' };
  }
  // 録画先：空きが最大の有効な変換済みの保存先（archive）
  const [archive] = await db
    .select({ id: storages.id, path: storages.path })
    .from(storages)
    .where(and(eq(storages.kind, 'archive'), eq(storages.enabled, true)))
    .orderBy(desc(sql`${storages.totalBytes} - ${storages.usedBytes}`), asc(storages.id))
    .limit(1);
  if (archive === undefined) return { status: 'no_archive' };
  const contentPath = reserveContentPath(
    options.archiveRoot,
    archive.path,
    reserveRelPath(channelDirLabel(channel.name), program.startAt, programId),
  );
  if (contentPath === null) return { status: 'no_archive' };

  // 重なり：足りない見込みなら知らせる。forceならフラグを付けて登録する
  const others = await loadPlanReservations(db, now);
  const check = checkCandidate(reserveTuners, others, {
    // 新しい行は既存のどの予約より大きい番号になる。同じ開始・同じ優先度なら番号の小さい（先に入れた）予約が
    // チューナーを持ち続けるので、足す予約を最後に並べる（0にすると、同時刻の既存の予約から奪う見込みになる）
    id: Number.MAX_SAFE_INTEGER,
    startAt: program.startAt,
    endAt: program.endAt,
    transportGroup: channel.transportGroup,
    channelType: channel.type,
    priority: base.priority,
  });
  const affected = new Set(check.affected);
  return {
    status: 'ready',
    conflicts: check.candidateFails
      ? others
          .filter((r) => affected.has(r.id))
          .map((r) => ({
            id: r.id,
            programName: r.programName,
            channelName: r.channelName,
            startAt: r.startAt,
          }))
      : null,
    values: {
      ...base,
      mode: 'tuner',
      backend: 'mirakc',
      status: 'pending',
      conflict: check.candidateFails,
      storageId: archive.id,
      contentPath,
    },
  };
}

/**
 * 予約の行を入れる。同じ番組の有効な予約が同時に入れられたときは、あとの側を`already_reserved`にする。
 *
 * @param db 書き込み先のDB
 * @param values 予約の行の値
 * @returns 登録した予約、またはalready_reserved
 */
async function insertReservation(
  db: Database,
  values: typeof reservations.$inferInsert,
): Promise<CreateReservationResult> {
  try {
    const [inserted] = await db
      .insert(reservations)
      .values(values)
      .returning({ id: reservations.id });
    if (inserted === undefined) return { status: 'already_reserved' };
    return {
      status: 'created',
      id: inserted.id,
      mode: values.mode,
      startAt: values.startAt,
      conflict: values.conflict === true,
    };
  } catch (error) {
    // 同じ番組の有効な予約は1つ（部分索引）。同時に入れられたら、あとの側を「すでに予約されています」にする
    if (isUniqueViolation(error)) return { status: 'already_reserved' };
    throw error;
  }
}

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === '23505';

/**
 * 予約を取り消す。録画の仕組みからの削除はcoordinatorが行う（external_idを残す）。
 * 録画中なら録画を止め、録れた分は残る。終わった予約は取り消せない。
 *
 * @param db 書き込み先のDB
 * @param id 予約のid
 * @returns 取り消したら`cancelled`、なければ`not_found`、すでに終わっていれば`already_done`
 */
export async function cancelReservation(
  db: Queryable,
  id: number,
): Promise<'cancelled' | 'not_found' | 'already_done'> {
  const [row] = await db
    .select({ status: reservations.status })
    .from(reservations)
    .where(eq(reservations.id, id));
  if (row === undefined) return 'not_found';
  if (!(activeStatuses as string[]).includes(row.status)) return 'already_done';
  const updated = await db
    .update(reservations)
    .set({ status: 'cancelled' })
    .where(and(eq(reservations.id, id), inArray(reservations.status, activeStatuses)))
    .returning({ id: reservations.id });
  return updated.length > 0 ? 'cancelled' : 'already_done';
}

/**
 * 規則が作った、まだ始まっていない予約を取り消す（規則の無効化・削除）。録画中・録画済みは残す。
 *
 * @see docs/design/reservation.md §4.1
 * @param db 書き込み先のDB
 * @param ruleId 規則のid
 * @returns 取り消した数
 */
export async function cancelPendingByRule(db: Queryable, ruleId: number): Promise<number> {
  const rows = await db
    .update(reservations)
    .set({ status: 'cancelled' })
    .where(
      and(
        eq(reservations.ruleId, ruleId),
        inArray(reservations.status, ['pending', 'waiting_epg', 'scheduled', 'rescheduling']),
      ),
    )
    .returning({ id: reservations.id });
  return rows.length;
}
