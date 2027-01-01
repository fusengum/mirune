/**
 * 毎回予約の規則（reservation_rules）の展開。
 *
 * 番組情報の取り込みのあとと、規則の保存のシグナルで、有効な規則ごとに、開始が15分より先で番組情報のある範囲（約8日）の
 * 番組を探し、有効な予約がなければ予約を作る。作る決め方（全録の局なら全録から残す、チューナーの有無、録画先）は
 * webの「予約する」と同じ`createReservation`。同じ番組を2つの規則が拾っても予約は1つ（先に展開した規則のもの）。
 * 何度呼んでも同じ結果になる。呼ぶのは`./sync`と、coordinatorの規則の保存のシグナルを受ける処理。
 *
 * @see docs/design/reservation.md §4.1
 * @module
 */
import { and, asc, eq, gte, inArray, isNull, lt, notExists, sql } from 'drizzle-orm';
import {
  type ReservationRule,
  activeStatuses,
  channels,
  createReservation,
  programs,
  reservationRules,
  reservations,
} from '@mirune/shared/db';
import {
  RULE_EXPAND_LEAD_MS,
  isSimulcastOnSub,
  isSubServiceId,
  keywordRuleMatches,
  mainServiceIdOf,
  normalizeKeyword,
} from '@mirune/shared/domain';
import type { Deps } from '../deps';
import { programGenres } from '../rules';

/** 番組情報のある範囲（BのEPGは約8日先まで） */
const HORIZON_MS = 8 * 86_400_000;

/** {@link expandReservationRules}の結果 */
export interface ExpandSummary {
  /** 展開した有効な規則の数 */
  rules: number;
  /** この回に作った予約の数 */
  created: number;
  /** 作れなかった（受けられるチューナーがない、保存先がない、など）。理由はログ */
  skipped: number;
}

/**
 * 規則に当たる番組を、開始の早い順に探す。有効な予約がある番組、規則を作る前に始まる番組、イベント共有の番組は除く。
 *
 * @param deps coordinatorの依存
 * @param rule 展開する規則
 * @param from 探す範囲の開始（この時刻以降に始まる番組）
 * @param to 探す範囲の終わり（この時刻より前に始まる番組）
 * @returns 規則に当たる番組と、その局
 */
async function candidates(deps: Deps, rule: ReservationRule, from: Date, to: Date) {
  const { db } = deps;
  const noActive = notExists(
    db
      .select({ id: reservations.id })
      .from(reservations)
      .where(
        and(eq(reservations.programId, programs.id), inArray(reservations.status, activeStatuses)),
      ),
  );
  const base = and(
    gte(programs.startAt, from),
    lt(programs.startAt, to),
    // 規則を作った時刻より前に始まる番組は対象にしない（「毎回残す」と同じ）
    gte(programs.startAt, rule.createdAt),
    noActive,
    // イベント共有の番組（サブチャンネルが本チャンネルと同じ放送の時間）は予約しない。本チャンネルのほうを予約する
    isNull(programs.sharedWithProgramId),
  );
  if (rule.kind === 'series') {
    if (rule.seriesId === null) return [];
    return db
      .select({ program: programs, channel: channels })
      .from(programs)
      .innerJoin(channels, eq(channels.id, programs.channelId))
      .where(and(base, eq(programs.seriesId, rule.seriesId)))
      .orderBy(asc(programs.startAt));
  }
  const keyword = normalizeKeyword(rule.keyword ?? '');
  if (keyword === '') return [];
  const rows = await db
    .select({ program: programs, channel: channels })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(
      and(
        base,
        sql`${programs.searchText} like ${`%${keyword.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`}`,
        rule.channelId === null ? undefined : eq(programs.channelId, rule.channelId),
      ),
    )
    .orderBy(asc(programs.startAt));
  // ジャンルと、キーワードの照合（SQLの絞り込みと同じ判定をもう一度、純粋関数で）
  return rows.filter(({ program, channel }) =>
    keywordRuleMatches(
      { keyword, channelId: rule.channelId, genreLv1: rule.genreLv1 },
      {
        channelId: channel.id,
        startAt: program.startAt,
        searchText: program.searchText,
        genres: programGenres(program.genres),
      },
    ),
  );
}

/**
 * 地デジのサブチャンネルの番組が、主チャンネルの同じ番組の再送なら、主チャンネルのほうだけを予約する。
 * 主チャンネルが登録されていなければ比べられないので、そのまま予約する。
 *
 * @param deps coordinatorの依存
 * @param program 予約しようとする番組
 * @param channel 番組の局
 * @returns 主チャンネルの再送ならtrue
 */
async function isSimulcast(
  deps: Deps,
  program: typeof programs.$inferSelect,
  channel: typeof channels.$inferSelect,
): Promise<boolean> {
  if (channel.type !== 'GR' || !isSubServiceId(channel.serviceId)) return false;
  const [main] = await deps.db
    .select({ id: channels.id })
    .from(channels)
    .where(
      and(
        eq(channels.networkId, channel.networkId),
        eq(channels.serviceId, mainServiceIdOf(channel.serviceId)),
      ),
    );
  if (main === undefined) return false;
  const mainPrograms = await deps.db
    .select({ name: programs.name, startAt: programs.startAt })
    .from(programs)
    .where(and(eq(programs.channelId, main.id), eq(programs.startAt, program.startAt)));
  return isSimulcastOnSub(program, mainPrograms);
}

/**
 * 有効な毎回予約の規則を展開し、当たる番組の予約を作る。
 *
 * @param deps coordinatorの依存
 * @returns 展開した規則の数、作った予約の数、作れなかった数
 */
export async function expandReservationRules(deps: Deps): Promise<ExpandSummary> {
  const { db, log, now } = deps;
  const rules = await db
    .select()
    .from(reservationRules)
    .where(eq(reservationRules.enabled, true))
    .orderBy(asc(reservationRules.createdAt), asc(reservationRules.id));
  const summary: ExpandSummary = { rules: rules.length, created: 0, skipped: 0 };
  if (rules.length === 0) return summary;
  const at = now();
  const from = new Date(at.getTime() + RULE_EXPAND_LEAD_MS);
  const to = new Date(at.getTime() + HORIZON_MS);

  for (const rule of rules) {
    let found;
    try {
      found = await candidates(deps, rule, from, to);
    } catch (error) {
      log.error({ err: error, ruleId: rule.id }, '毎回予約の規則の番組を探せなかった');
      continue;
    }
    for (const { program, channel } of found) {
      if (rule.kind === 'keyword' && (await isSimulcast(deps, program, channel))) continue;
      const result = await createReservation(db, program.id, {
        ruleId: rule.id,
        createdBy: rule.createdBy,
        keepAfter: rule.keepAfter,
        priority: rule.priority,
        // 重なりはフラグと通知で知らせる（規則からは確認を出せない）
        force: true,
        archiveRoot: deps.archiveRoot,
        now: at,
      });
      if (result.status === 'created') {
        summary.created += 1;
        log.info(
          {
            ruleId: rule.id,
            kind: rule.kind,
            reservationId: result.id,
            programId: program.id,
            mode: result.mode,
            conflict: result.conflict,
          },
          '毎回予約の規則から予約を作った',
        );
      } else if (result.status !== 'already_reserved') {
        summary.skipped += 1;
        log.debug(
          { ruleId: rule.id, programId: program.id, reason: result.status },
          '毎回予約の規則の番組を予約できなかった',
        );
      }
    }
  }
  if (summary.created > 0 || summary.skipped > 0) {
    log.info({ ...summary }, '毎回予約の規則を展開した');
  }
  return summary;
}
