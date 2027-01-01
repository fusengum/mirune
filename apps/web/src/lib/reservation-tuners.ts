/**
 * 予約の画面の「チューナーごと」の表を組み立てる。
 *
 * 予約・視聴用チューナーを列、時刻を縦に並べ、チューナーで録る有効な予約を置く。列の割り当ては見込み
 * （`planTunerLanes`）で、録画できない見込み（conflict）の予約は最後の列に置く。全録から残す予約は
 * チューナーを使わないので、数だけ返す。DBは`getTunerSchedule`・`tunerScheduleDays`だけが読み、
 * 表の形にする`buildTunerSchedule`は副作用がない。
 *
 * @see docs/design/reservation.md §15.2
 * @module
 */
import { and, asc, eq, gt, inArray, lt, max, sql } from 'drizzle-orm';
import {
  type Database,
  activeStatuses,
  channels,
  programs,
  reservations,
  tuners,
} from '@mirune/shared/db';
import { type ReserveTunerBand, planTunerLanes } from '@mirune/shared/domain';
import {
  type GuideDay,
  MAX_FUTURE_DAYS,
  MINUTES_PER_DAY,
  addDays,
  dayEnd,
  dayStart,
  minutesFromDayStart,
} from './guide-time';

/** チューナーごとの表に置く、予約1件 */
export interface TunerScheduleItem {
  id: number;
  programId: number;
  programName: string;
  channelName: string;
  startAt: Date;
  endAt: Date;
  status: string;
  /** 日の始まりからの分と長さ（その日の中に切った値） */
  startMin: number;
  lengthMin: number;
  /** 録画できない見込みの列の中の位置。録画できる見込みならnull */
  missedLane: number | null;
}

/** チューナーごとの表の列（チューナー1台） */
export interface TunerScheduleColumn {
  /** 「チューナー1」 */
  label: string;
  /** 受けられる放送（「地デジ」「BS・CS」「地デジ・BS・CS」） */
  bands: string;
  items: TunerScheduleItem[];
}

/** その日のチューナーごとの表 */
export interface TunerSchedule {
  columns: TunerScheduleColumn[];
  /** 録画できない見込みの予約。なければ空（列を出さない） */
  missed: TunerScheduleItem[];
  /** 録画できない見込みの列の中の数 */
  missedLanes: number;
  /** 予約がチューナーの台数を超える時間（録画できない見込みの予約の時間を合わせたもの。分） */
  short: { startMin: number; lengthMin: number }[];
}

/**
 * 予約の画面のURL。一覧は今のURLのまま、チューナーごとは`?view=tuners&day=…`。
 * `programId`を渡すと、その画面の上に番組の詳細を開く（`&program=…`。閉じると予約の画面に戻る）
 *
 * @param view - 表示する画面（一覧、またはチューナーごと）
 * @param day - チューナーごとで表示する日。一覧では使わない
 * @param programId - 開く番組の詳細の番組ID
 * @returns 予約の画面のURL
 */
export function reservationsHref(
  view: 'list' | 'tuners',
  day?: GuideDay,
  programId?: number,
): string {
  const params = new URLSearchParams();
  if (view === 'tuners') params.set('view', 'tuners');
  if (view === 'tuners' && day !== undefined) params.set('day', day);
  if (programId !== undefined) params.set('program', String(programId));
  const query = params.toString();
  return query === '' ? '/reservations' : `/reservations?${query}`;
}

const BAND_LABELS = { gr: '地デジ', bs_cs: 'BS・CS', any: '地デジ・BS・CS' } as const;

/**
 * チューナーが受けられる放送の表示名にする。
 *
 * @param tuner - 予約・視聴用チューナーの受けられる放送
 * @returns 「地デジ」「BS・CS」「地デジ・BS・CS」のいずれか
 */
export function tunerBandsLabel(tuner: ReserveTunerBand): string {
  return BAND_LABELS[tuner.band];
}

/** 表を組み立てる元になる、予約と番組・局を結んだ1行 */
export interface TunerScheduleRow {
  id: number;
  programId: number;
  programName: string;
  channelName: string;
  startAt: Date;
  endAt: Date;
  status: string;
  conflict: boolean;
  priority: number;
  transportGroup: string;
  channelType: 'GR' | 'BS' | 'CS';
}

/**
 * 予約の行を、チューナーごとの表の形にする（副作用なし）。
 *
 * @param day - 表にする日。その日の中に収まるよう開始・長さを切る
 * @param tunerBands - 予約・視聴用チューナーの受けられる放送。列の並びと同じ
 * @param rows - その日に重なる有効な予約
 * @returns 列、録画できない見込みの予約、足りない時間
 */
export function buildTunerSchedule(
  day: GuideDay,
  tunerBands: readonly ReserveTunerBand[],
  rows: readonly TunerScheduleRow[],
): TunerSchedule {
  const conflicts = new Set(rows.filter((row) => row.conflict).map((row) => row.id));
  const lanes = planTunerLanes(tunerBands, rows, conflicts);
  const place = (row: TunerScheduleRow): TunerScheduleItem => {
    const start = Math.max(0, minutesFromDayStart(day, row.startAt));
    const end = Math.min(MINUTES_PER_DAY, minutesFromDayStart(day, row.endAt));
    return {
      id: row.id,
      programId: row.programId,
      programName: row.programName,
      channelName: row.channelName,
      startAt: row.startAt,
      endAt: row.endAt,
      status: row.status,
      startMin: start,
      lengthMin: Math.max(0, end - start),
      missedLane: lanes.missed.get(row.id) ?? null,
    };
  };
  const columns = tunerBands.map((tuner, index) => ({
    label: `チューナー${index + 1}`,
    bands: tunerBandsLabel(tuner),
    items: rows.filter((row) => lanes.tuner.get(row.id) === index).map(place),
  }));
  const missed = rows.filter((row) => lanes.missed.has(row.id)).map(place);
  // 録画できない見込みの予約の時間を、重なりをまとめて並べる
  const short: { startMin: number; lengthMin: number }[] = [];
  for (const item of [...missed].sort((a, b) => a.startMin - b.startMin)) {
    const last = short[short.length - 1];
    const end = item.startMin + item.lengthMin;
    if (last !== undefined && item.startMin <= last.startMin + last.lengthMin) {
      last.lengthMin = Math.max(last.lengthMin, end - last.startMin);
    } else {
      short.push({ startMin: item.startMin, lengthMin: item.lengthMin });
    }
  }
  return { columns, missed, missedLanes: lanes.missedLanes, short };
}

/**
 * チューナーごとの表の日付の範囲を返す。今日から、これからの予約のある最後の日まで（最大7日先）。
 *
 * @param db - DBの接続
 * @param today - 今日
 * @returns 表の最初の日と最後の日
 */
export async function tunerScheduleDays(
  db: Database,
  today: GuideDay,
): Promise<{ first: GuideDay; last: GuideDay }> {
  const [row] = await db
    .select({ last: max(reservations.startAt) })
    .from(reservations)
    .where(inArray(reservations.status, activeStatuses));
  const limit = addDays(today, MAX_FUTURE_DAYS);
  let last = today;
  if (row?.last != null) {
    for (let day = today; day <= limit && dayStart(day) <= row.last; day = addDays(day, 1)) {
      last = day;
    }
  }
  return { first: today, last };
}

/**
 * その日のチューナーごとの表と、全録から残す予約の数を読む。
 *
 * @param db - DBの接続
 * @param day - 表にする日
 * @returns チューナーごとの表と、全録から残す予約の数
 */
export async function getTunerSchedule(
  db: Database,
  day: GuideDay,
): Promise<TunerSchedule & { timeshiftCount: number }> {
  const from = dayStart(day);
  const to = dayEnd(day);
  const overlapsDay = and(
    inArray(reservations.status, activeStatuses),
    lt(reservations.startAt, to),
    gt(reservations.endAt, from),
  );
  const [tunerRows, rows, [timeshift]] = await Promise.all([
    db
      .select({ band: tuners.band })
      .from(tuners)
      .where(eq(tuners.role, 'reserve'))
      .orderBy(asc(tuners.sortOrder), asc(tuners.id)),
    db
      .select({
        id: reservations.id,
        programId: reservations.programId,
        programName: programs.name,
        channelName: channels.name,
        startAt: reservations.startAt,
        endAt: reservations.endAt,
        status: reservations.status,
        conflict: reservations.conflict,
        priority: reservations.priority,
        transportGroup: channels.transportGroup,
        channelType: channels.type,
      })
      .from(reservations)
      .innerJoin(programs, eq(programs.id, reservations.programId))
      .innerJoin(channels, eq(channels.id, reservations.channelId))
      .where(and(overlapsDay, eq(reservations.mode, 'tuner'), eq(reservations.backend, 'mirakc')))
      .orderBy(asc(reservations.startAt), asc(reservations.id)),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(reservations)
      .where(and(overlapsDay, eq(reservations.mode, 'timeshift'))),
  ]);
  return { ...buildTunerSchedule(day, tunerRows, rows), timeshiftCount: timeshift?.count ?? 0 };
}
