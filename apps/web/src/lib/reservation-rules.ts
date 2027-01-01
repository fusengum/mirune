/**
 * 毎回予約の規則。シリーズの規則は番組の詳細の「毎回予約」から、キーワードの規則は検索の「この条件で毎回予約」から作る。
 * 展開（番組ごとの予約を作る）はcoordinatorが行う（シグナルはsignals.ts）。規則はこのMiruneでひとつ。
 * DBのreservation_rules・reservations・series・programsを読み書きする。
 *
 * @see docs/design/reservation.md §4
 * @module
 */
import { and, asc, desc, eq, gte, lt, sql } from 'drizzle-orm';
import {
  type Database,
  type ReservationRule,
  cancelPendingByRule,
  channels,
  ensureProgramSeries,
  programs,
  reservationRules,
  reservations,
  series,
} from '@mirune/shared/db';
import {
  RULE_EXPAND_LEAD_MS,
  describeKeywordRule,
  genreMajorName,
  normalizeKeyword,
} from '@mirune/shared/domain';

const DAY_MS = 86_400_000;
/** 「今後7日で当たる番組」の範囲 */
const MATCH_DAYS = 7;

/** シリーズの規則の操作の結果。付いた、付いていない、番組がない、番組にシリーズがない */
export type SeriesRuleResult =
  | { status: 'on'; ruleId: number; seriesId: number; name: string }
  | { status: 'off' }
  | { status: 'not_found' }
  | { status: 'no_series' };

/**
 * 番組のシリーズに「毎回予約」を付ける（すでに付いていれば何もしない）
 *
 * @param db DB
 * @param programId 番組の番号
 * @param createdBy 作った人（今の人。録って残すときの持ち主になる）
 * @returns 操作の結果
 */
export async function enableSeriesRule(
  db: Database,
  programId: number,
  createdBy: number | null = null,
): Promise<SeriesRuleResult> {
  const [program] = await db
    .select({ id: programs.id })
    .from(programs)
    .where(eq(programs.id, programId));
  if (program === undefined) return { status: 'not_found' };
  const found = await ensureProgramSeries(db, programId);
  if (found === null) return { status: 'no_series' };
  const [existing] = await db
    .select({ id: reservationRules.id, enabled: reservationRules.enabled })
    .from(reservationRules)
    .where(and(eq(reservationRules.kind, 'series'), eq(reservationRules.seriesId, found.id)));
  if (existing !== undefined) {
    if (!existing.enabled) {
      await db
        .update(reservationRules)
        .set({ enabled: true })
        .where(eq(reservationRules.id, existing.id));
    }
    return { status: 'on', ruleId: existing.id, seriesId: found.id, name: found.name };
  }
  const [inserted] = await db
    .insert(reservationRules)
    .values({ kind: 'series', seriesId: found.id, createdBy })
    .onConflictDoNothing()
    .returning({ id: reservationRules.id });
  if (inserted === undefined) {
    const [again] = await db
      .select({ id: reservationRules.id })
      .from(reservationRules)
      .where(and(eq(reservationRules.kind, 'series'), eq(reservationRules.seriesId, found.id)));
    return { status: 'on', ruleId: again?.id ?? 0, seriesId: found.id, name: found.name };
  }
  return { status: 'on', ruleId: inserted.id, seriesId: found.id, name: found.name };
}

/**
 * 番組のシリーズの「毎回予約」をやめる（規則を消し、まだ始まっていない予約を取り消す）。付いていなくても成功
 *
 * @param db DB
 * @param programId 番組の番号
 * @returns 操作の結果
 */
export async function disableSeriesRuleOfProgram(
  db: Database,
  programId: number,
): Promise<SeriesRuleResult> {
  const [program] = await db
    .select({ seriesId: programs.seriesId })
    .from(programs)
    .where(eq(programs.id, programId));
  if (program === undefined) return { status: 'not_found' };
  if (program.seriesId === null) return { status: 'off' };
  const [rule] = await db
    .select({ id: reservationRules.id })
    .from(reservationRules)
    .where(
      and(eq(reservationRules.kind, 'series'), eq(reservationRules.seriesId, program.seriesId)),
    );
  if (rule !== undefined) await deleteRule(db, rule.id);
  return { status: 'off' };
}

/** キーワードの規則の条件 */
export interface KeywordRuleInput {
  /** キーワード */
  keyword: string;
  /** 絞り込むチャンネルのID。絞り込まないときはnull */
  channelId: number | null;
  /** 絞り込むジャンルの大分類。絞り込まないときはnull */
  genreLv1: number | null;
}

/** キーワードの規則を作った結果。作った、同じ条件がある、キーワードが空 */
export type KeywordRuleResult =
  | { status: 'created'; ruleId: number; keyword: string }
  | { status: 'exists'; ruleId: number }
  | { status: 'empty' };

/**
 * キーワードの規則を作る（検索の「この条件で毎回予約」）。同じ条件の規則があればそれを返す
 *
 * @param db DB
 * @param input 規則の条件
 * @param createdBy 作った人（今の人。録って残すときの持ち主になる）
 * @returns 作った結果
 */
export async function createKeywordRule(
  db: Database,
  input: KeywordRuleInput,
  createdBy: number | null = null,
): Promise<KeywordRuleResult> {
  const keyword = normalizeKeyword(input.keyword).slice(0, 100);
  if (keyword === '') return { status: 'empty' };
  const [existing] = await db
    .select({ id: reservationRules.id })
    .from(reservationRules)
    .where(
      and(
        eq(reservationRules.kind, 'keyword'),
        eq(reservationRules.keyword, keyword),
        input.channelId === null
          ? sql`${reservationRules.channelId} is null`
          : eq(reservationRules.channelId, input.channelId),
        input.genreLv1 === null
          ? sql`${reservationRules.genreLv1} is null`
          : eq(reservationRules.genreLv1, input.genreLv1),
      ),
    );
  if (existing !== undefined) {
    await db
      .update(reservationRules)
      .set({ enabled: true })
      .where(eq(reservationRules.id, existing.id));
    return { status: 'exists', ruleId: existing.id };
  }
  const [inserted] = await db
    .insert(reservationRules)
    .values({
      kind: 'keyword',
      keyword,
      channelId: input.channelId,
      genreLv1: input.genreLv1,
      createdBy,
    })
    .returning({ id: reservationRules.id });
  if (inserted === undefined) return { status: 'empty' };
  return { status: 'created', ruleId: inserted.id, keyword };
}

/**
 * 規則を消す（まだ始まっていない予約は取り消す。録画中・録画済みは残す）。なければfalse
 *
 * @param db DB
 * @param ruleId 規則のID
 * @returns 消したときはtrue
 */
export async function deleteRule(db: Database, ruleId: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    await cancelPendingByRule(tx, ruleId);
    const removed = await tx
      .delete(reservationRules)
      .where(eq(reservationRules.id, ruleId))
      .returning({ id: reservationRules.id });
    return removed.length > 0;
  });
}

/** 一覧の1件 */
export interface RuleEntry {
  /** 規則のID */
  id: number;
  /** 規則の種類 */
  kind: ReservationRule['kind'];
  /** 条件の名前（シリーズ名、またはキーワード・局・ジャンル） */
  label: string;
  /** シリーズの規則の局名。キーワードの規則は絞り込みの局（なければnull） */
  channelName: string | null;
  /** 録った番組を残すか */
  keepAfter: boolean;
  /** 優先度 */
  priority: number;
  /** 有効か */
  enabled: boolean;
  /** 今後7日で当たる番組（有効な予約を作ってある番組）の数 */
  upcomingCount: number;
  /** この規則で録画した（終わった予約の）数 */
  finishedCount: number;
  /** 規則を作った時刻 */
  since: Date;
}

/**
 * 規則の一覧（新しい順）。当たる番組の数は、規則から作った有効な予約の数（展開はcoordinatorが行う）
 *
 * @param db DB
 * @returns 規則の一覧
 */
export async function listRules(db: Database): Promise<RuleEntry[]> {
  const rows = await db
    .select({
      rule: reservationRules,
      seriesName: series.name,
      seriesChannelName: sql<string | null>`(
        select c.name from channels c where c.id = ${series.channelId}
      )`,
      channelName: channels.name,
      upcomingCount: sql<number>`(
        select count(*)::int from reservations r
        where r.rule_id = ${reservationRules.id}
          and r.status in ('pending', 'waiting_epg', 'scheduled', 'rescheduling', 'recording')
      )`,
      finishedCount: sql<number>`(
        select count(*)::int from reservations r
        where r.rule_id = ${reservationRules.id} and r.status = 'finished'
      )`,
    })
    .from(reservationRules)
    .leftJoin(series, eq(series.id, reservationRules.seriesId))
    .leftJoin(channels, eq(channels.id, reservationRules.channelId))
    .orderBy(desc(reservationRules.createdAt), asc(reservationRules.id));
  return rows.map((row) => ({
    id: row.rule.id,
    kind: row.rule.kind,
    label:
      row.rule.kind === 'series'
        ? (row.seriesName ?? '')
        : describeKeywordRule({
            keyword: row.rule.keyword ?? '',
            channelName: row.channelName,
            genreName: row.rule.genreLv1 === null ? null : genreMajorName(row.rule.genreLv1),
          }),
    channelName: row.rule.kind === 'series' ? row.seriesChannelName : row.channelName,
    keepAfter: row.rule.keepAfter,
    priority: row.rule.priority,
    enabled: row.rule.enabled,
    upcomingCount: row.upcomingCount,
    finishedCount: row.finishedCount,
    since: row.rule.createdAt,
  }));
}

/**
 * 検索の条件に、同じキーワードの規則がすでにあるか（「この条件で毎回予約」の表示に使う）
 *
 * @param db DB
 * @param input 規則の条件
 * @returns 有効な規則のID。なければnull
 */
export async function findKeywordRule(
  db: Database,
  input: KeywordRuleInput,
): Promise<number | null> {
  const keyword = normalizeKeyword(input.keyword);
  if (keyword === '') return null;
  const [row] = await db
    .select({ id: reservationRules.id })
    .from(reservationRules)
    .where(
      and(
        eq(reservationRules.kind, 'keyword'),
        eq(reservationRules.keyword, keyword),
        eq(reservationRules.enabled, true),
        input.channelId === null
          ? sql`${reservationRules.channelId} is null`
          : eq(reservationRules.channelId, input.channelId),
        input.genreLv1 === null
          ? sql`${reservationRules.genreLv1} is null`
          : eq(reservationRules.genreLv1, input.genreLv1),
      ),
    );
  return row?.id ?? null;
}

/**
 * 今後7日の、規則から作った予約の番組（一覧の「当たる番組」の中身）。開始の早い順
 *
 * @param db DB
 * @param ruleId 規則のID
 * @param now いまの時刻
 * @returns 予約の番組
 */
export async function listRuleMatches(
  db: Database,
  ruleId: number,
  now: Date,
): Promise<{ programId: number; name: string; channelName: string; startAt: Date }[]> {
  return db
    .select({
      programId: programs.id,
      name: programs.name,
      channelName: channels.name,
      startAt: programs.startAt,
    })
    .from(reservations)
    .innerJoin(programs, eq(programs.id, reservations.programId))
    .innerJoin(channels, eq(channels.id, reservations.channelId))
    .where(
      and(
        eq(reservations.ruleId, ruleId),
        gte(reservations.startAt, new Date(now.getTime() - RULE_EXPAND_LEAD_MS)),
        lt(reservations.startAt, new Date(now.getTime() + MATCH_DAYS * DAY_MS)),
        sql`${reservations.status} in ('pending', 'waiting_epg', 'scheduled', 'rescheduling', 'recording')`,
      ),
    )
    .orderBy(asc(reservations.startAt));
}
