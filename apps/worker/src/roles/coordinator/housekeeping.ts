/**
 * 古くなった番組と履歴の片づけ。維持の時刻に1回、retentionキューの`maintenance`のジョブから呼ぶ。
 *
 * - 番組情報から消えた、まだ始まっていない番組を消す（録画・予約・残す・続きの位置などの行が指しているものは消さない）
 * - 放送が済んだ番組の行は、全録している局の全録の範囲の外と、全録していない局の過去の日の分を消す
 *   （録画・予約・残すなどが指すものは消さない）
 * - ジョブ、通知、受信の記録、設定のリビジョンの履歴は、期限（90日）を過ぎたものを消す
 * - 行のないキャプチャのファイルを消す（{@link sweepOrphanCaptureFiles}）
 *
 * 各処理は独立していて、どれかが失敗しても残りは続ける。消すのはDBの行だけで、録画のファイルには触れない。
 *
 * @see docs/design/retention.md §9
 * @module
 */
import { type SQL, and, inArray, lt, sql } from 'drizzle-orm';
import {
  channelHealth,
  configRevisions,
  jobs,
  notifications,
  playableBroadcastStatusList,
  recommendationLogs,
  watchEvents,
} from '@mirune/shared/db';
import { sweepOrphanCaptureFiles } from './capture-files';
import type { Deps } from './deps';
import { DAY_MS } from './deps';

/** 履歴（ジョブ、通知、受信の記録、設定のリビジョン）を残す日数 */
export const HISTORY_RETENTION_DAYS = 90;

/** 再生の記録（`watch_events`）とおすすめに出した記録（`recommendation_logs`）を残す日数 */
export const VIEWING_LOG_RETENTION_DAYS = 365;

/**
 * 番組情報から消えて（`programs.missing_since`）、この日数を過ぎた「まだ始まっていない番組」を消す。
 * 取り込みはAの全録・ネットワーク越しのマシン・予約・視聴用で間隔が違い、予約・視聴用は空いたときに局を順に集める
 * ので、数日は待つ。
 */
export const VANISHED_PROGRAM_GRACE_DAYS = 3;

/** 1回のSQLで消す番組の上限（長い処理でテーブルを止めない） */
const PROGRAM_BATCH = 5_000;

/**
 * 番組情報から消えた、まだ始まっていない番組を消す。
 *
 * 消す条件は、始まっていない、番組情報から消えて{@link VANISHED_PROGRAM_GRACE_DAYS}日を過ぎている（`missing_since`は、その局の番組を
 * 取り込めたときだけ付くので、局ごと取り込めなくなっただけの番組は消えない）、そして、次のどの行も指していないことである。
 * 録画（`program_media`、`recordings`）、予約（`reservations`）、残す（`keeps`）、続きの位置（`watch_states`）、ジョブ（`jobs`）、
 * 局ロゴの元の番組（`cm_logos`）。
 *
 * @param deps - DB、ログ、現在時刻
 * @returns 消した行の数
 */
export async function pruneVanishedPrograms(
  deps: Pick<Deps, 'db' | 'log' | 'now'>,
): Promise<number> {
  const now = deps.now();
  const cutoff = new Date(now.getTime() - VANISHED_PROGRAM_GRACE_DAYS * DAY_MS);
  let total = 0;
  for (;;) {
    const result = await deps.db.execute(sql`
      delete from programs
      where id in (
        select p.id from programs p
        where p.start_at > ${now.toISOString()}::timestamptz
          and p.missing_since < ${cutoff.toISOString()}::timestamptz
          and not exists (select 1 from program_media m where m.program_id = p.id)
          and not exists (select 1 from recordings rec where rec.program_id = p.id)
          and not exists (select 1 from reservations r where r.program_id = p.id)
          and not exists (select 1 from keeps k where k.program_id = p.id)
          and not exists (select 1 from watch_states w where w.program_id = p.id)
          and not exists (select 1 from jobs j where j.program_id = p.id)
          and not exists (select 1 from cm_logos l where l.source_program_id = p.id)
        limit ${PROGRAM_BATCH}
      )
    `);
    const count = result.count;
    total += count;
    if (count < PROGRAM_BATCH) break;
  }
  if (total > 0) {
    deps.log.info({ count: total }, '番組情報から消えた、まだ始まっていない番組を消した');
  }
  return total;
}

/** 1回のSQLで消す、放送が済んだ番組の数 */
const PAST_PROGRAM_BATCH = 1_000;
/** 維持の時刻の1回で消す、放送が済んだ番組の上限。最初の実行の大量の削除を、何日かに分けてWALを一度に出さない */
export const PAST_PROGRAM_RUN_LIMIT = 30_000;
/** 1回のSQLのあいだに置く待ち時間（ミリ秒） */
const PAST_PROGRAM_PAUSE_MS = 200;

/**
 * 放送日（午前5時区切り、日本時間）の始まりを求めるSQLの式を作る。
 *
 * @param at - 時刻を表すSQLの式
 * @returns 放送日の始まりを表すSQLの式
 */
const broadcastDayStart = (at: SQL) =>
  sql`(date_trunc('day', (${at} at time zone 'Asia/Tokyo') - interval '5 hours') + interval '5 hours') at time zone 'Asia/Tokyo'`;

/**
 * 放送が済んだ番組のうち、消してよいもの（番組のIDと、全録の範囲を持つ局の番組か）を選ぶSQLを作る。
 *
 * - 全録している局（今全録している、または全録から外したがDRがリングに残っている）は、その局の全録の範囲（その局の、
 *   全録で録った録画のうち、いちばん古いものの放送日。残した番組は数えない）の中の番組を、録画がなくても残す
 * - それ以外の局は、放送日が過去になった番組を消す
 * - どちらも、録画（`program_media`、`recordings`）、予約、残す、ジョブ、キャプチャ、局ロゴの元の番組、
 *   ほかの番組が指す共有（`shared_with_program_id`）のどれかが指している番組は消さない。
 *   続きの位置、再生の記録、スキは番組の行を消しても残る（続きの位置は、番組の行といっしょに消える）
 *
 * 結果の`ranged`は、全録の範囲を持つ局の番組か（範囲の外のために消す番組）。`false`は、全録していない局の過去の日の番組。
 *
 * @param now - 現在時刻
 * @returns 番組のIDと`ranged`を返すSQL
 */
function prunablePastPrograms(now: Date) {
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  return sql`
    with bound as (
      select c.id as channel_id,
        (o.at is not null and (c.timeshift_enabled or o.detached)) as ranged,
        case when o.at is not null and (c.timeshift_enabled or o.detached)
          then least(${broadcastDayStart(sql`o.at`)}, ${broadcastDayStart(nowSql)})
          else ${broadcastDayStart(nowSql)} end as keep_from
      from channels c
      left join (
        select p.channel_id, min(p.start_at) as at, bool_or(m.status = 'detached') as detached
        from program_media m
        join recordings rec on rec.id = m.recording_id
        join programs p on p.id = m.program_id
        where m.deleted_at is null
          and rec.origin = 'timeshift'
          and m.status in ('queued', 'extracting', 'encoding', 'verifying', 'ready',
            'recording', 'available', 'detached')
          and not exists (select 1 from keeps k where k.program_id = p.id)
        group by p.channel_id
      ) o on o.channel_id = c.id
    )
    select p.id, b.ranged
    from programs p
    join bound b on b.channel_id = p.channel_id
    where p.start_at < b.keep_from
      and p.end_at <= ${nowSql}
      and not exists (select 1 from program_media x where x.program_id = p.id)
      and not exists (select 1 from recordings x where x.program_id = p.id)
      and not exists (select 1 from reservations x where x.program_id = p.id)
      and not exists (select 1 from keeps x where x.program_id = p.id)
      and not exists (select 1 from jobs x where x.program_id = p.id)
      and not exists (select 1 from captures x where x.program_id = p.id)
      and not exists (select 1 from cm_logos x where x.source_program_id = p.id)
      and not exists (select 1 from programs x where x.shared_with_program_id = p.id)
  `;
}

/**
 * 再生できる実体がない番組の、続きの位置（`watch_states`）の行を選ぶSQLを作る。
 *
 * @param now - 現在時刻
 * @returns ユーザーのIDと番組のIDを返すSQL
 */
const orphanWatchStates = (now: Date) => sql`
  select ws.user_id, ws.program_id from watch_states ws
  where exists (select 1 from programs p where p.id = ws.program_id and p.end_at <= ${now.toISOString()}::timestamptz)
  and not exists (
    select 1 from program_media m
    where m.program_id = ws.program_id and m.deleted_at is null
      and (
        (m.kind = 'converted' and m.status in ('queued', 'extracting', 'encoding', 'verifying', 'ready'))
        or (m.kind = 'broadcast' and m.status in (${playableBroadcastStatusList}))
      )
  )
`;

/** {@link planPastPrograms}の結果 */
export interface PastProgramPlan {
  /** 全録の範囲の外で消す番組（全録している局） */
  outsideRange: number;
  /** 過去の日になったので消す番組（全録していない局） */
  pastDay: number;
  /** 一緒に消す続きの位置の行（番組の行が消えるものは含まない。再生できる実体がない番組の分） */
  watchStates: number;
}

/**
 * 消す番組と続きの位置の数を数える。消さない（`mirune admin programs-plan`）。
 *
 * @param deps - DBと現在時刻
 * @returns 消す番組と続きの位置の数
 */
export async function planPastPrograms(deps: Pick<Deps, 'db' | 'now'>): Promise<PastProgramPlan> {
  const rows = await deps.db.execute(sql`
    select ranged, count(*)::int as n from (${prunablePastPrograms(deps.now())}) t group by ranged
  `);
  const states = await deps.db.execute(
    sql`select count(*)::int as n from (${orphanWatchStates(deps.now())}) t`,
  );
  const count = (ranged: boolean) => Number(rows.find((r) => r.ranged === ranged)?.n ?? 0);
  return {
    outsideRange: count(true),
    pastDay: count(false),
    watchStates: Number(states[0]?.n ?? 0),
  };
}

/**
 * 指定の時間待つ。
 *
 * @param ms - 待つ時間（ミリ秒）
 * @returns 待ち終わったら解決するPromise
 */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 放送が済んだ番組の行を、少しずつ消す（1回に`PAST_PROGRAM_BATCH`本、待ち時間を置いて、1回の維持で
 * {@link PAST_PROGRAM_RUN_LIMIT}本まで）。続きの位置は、録画がなくなった番組の分を消す。
 *
 * @param deps - DB、ログ、現在時刻
 * @param options - SQLの間に置く待ち時間（ミリ秒）と、1回の維持で消す番組の上限
 * @returns 消した番組と続きの位置の行の数
 */
export async function prunePastPrograms(
  deps: Pick<Deps, 'db' | 'log' | 'now'>,
  options: { pauseMs?: number; runLimit?: number } = {},
): Promise<{ programs: number; watchStates: number }> {
  const pauseMs = options.pauseMs ?? PAST_PROGRAM_PAUSE_MS;
  const runLimit = options.runLimit ?? PAST_PROGRAM_RUN_LIMIT;
  const candidates = prunablePastPrograms(deps.now());
  let programsDeleted = 0;
  while (programsDeleted < runLimit) {
    const limit = Math.min(PAST_PROGRAM_BATCH, runLimit - programsDeleted);
    const result = await deps.db.execute(sql`
      delete from programs where id in (select id from (${candidates}) t limit ${limit})
    `);
    programsDeleted += result.count;
    if (result.count < limit) break;
    await sleep(pauseMs);
  }
  let statesDeleted = 0;
  for (;;) {
    const result = await deps.db.execute(sql`
      delete from watch_states w using (select * from (${orphanWatchStates(deps.now())}) t limit ${PAST_PROGRAM_BATCH}) o
      where w.user_id = o.user_id and w.program_id = o.program_id
    `);
    statesDeleted += result.count;
    if (result.count < PAST_PROGRAM_BATCH) break;
    await sleep(pauseMs);
  }
  if (programsDeleted + statesDeleted > 0) {
    deps.log.info(
      {
        programs: programsDeleted,
        watchStates: statesDeleted,
        limited: programsDeleted >= runLimit,
      },
      '放送が済んで、残す理由のない番組と、録画がなくなった番組の続きの位置を消した',
    );
  }
  return { programs: programsDeleted, watchStates: statesDeleted };
}

/** {@link pruneHistory}で消した行の数 */
export interface HistoryPruneSummary {
  /** 消したジョブの数 */
  jobs: number;
  /** 消した通知の数 */
  notifications: number;
  /** 消した受信の記録の数 */
  channelHealth: number;
  /** 消した設定のリビジョンの数 */
  configRevisions: number;
}

/**
 * 履歴のテーブルを、期限（{@link HISTORY_RETENTION_DAYS}日）で消す。
 *
 * - ジョブ：終わったもの（完了・失敗・取り消し）のみ。待ち・実行中は消さない
 * - 通知、受信の記録：作った時刻・記録した時刻が期限より前のもの
 * - 設定のリビジョン：反映待ちと、各対象の今のリビジョン（反映待ちか反映済みのうち最も新しいものと、反映済みのうち最も新しいもの。
 *   全録の設定を作り直すときに読む）は残す
 *
 * @param deps - DB、ログ、現在時刻
 * @returns テーブルごとに消した行の数
 */
export async function pruneHistory(
  deps: Pick<Deps, 'db' | 'log' | 'now'>,
): Promise<HistoryPruneSummary> {
  const cutoff = new Date(deps.now().getTime() - HISTORY_RETENTION_DAYS * DAY_MS);
  const { db } = deps;
  const prunedJobs = await db
    .delete(jobs)
    .where(
      and(
        inArray(jobs.state, ['completed', 'failed', 'cancelled']),
        sql`coalesce(${jobs.finishedAt}, ${jobs.updatedAt}) < ${cutoff.toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: jobs.id });
  const prunedNotifications = await db
    .delete(notifications)
    .where(lt(notifications.createdAt, cutoff))
    .returning({ id: notifications.id });
  const prunedHealth = await db
    .delete(channelHealth)
    .where(lt(channelHealth.at, cutoff))
    .returning({ id: channelHealth.id });
  const prunedRevisions = await db
    .delete(configRevisions)
    .where(
      and(
        inArray(configRevisions.status, ['applied', 'failed', 'superseded']),
        lt(configRevisions.createdAt, cutoff),
        sql`${configRevisions.id} not in (
          select max(r.id) from config_revisions r
          where r.status in ('pending', 'applied')
          group by r.target
          union
          select max(r.id) from config_revisions r
          where r.status = 'applied'
          group by r.target
        )`,
      ),
    )
    .returning({ id: configRevisions.id });
  const summary = {
    jobs: prunedJobs.length,
    notifications: prunedNotifications.length,
    channelHealth: prunedHealth.length,
    configRevisions: prunedRevisions.length,
  };
  if (Object.values(summary).some((count) => count > 0)) {
    deps.log.info(summary, '期限を過ぎた履歴を消した');
  }
  return summary;
}

/**
 * 再生の記録とおすすめに出した記録を、1年（{@link VIEWING_LOG_RETENTION_DAYS}日）より古いものから消す。
 *
 * @param deps - DB、ログ、現在時刻
 * @returns 消した再生の記録とおすすめに出した記録の数
 */
export async function pruneViewingLogs(
  deps: Pick<Deps, 'db' | 'log' | 'now'>,
): Promise<{ watchEvents: number; recommendationLogs: number }> {
  const cutoff = new Date(deps.now().getTime() - VIEWING_LOG_RETENTION_DAYS * DAY_MS);
  const events = await deps.db
    .delete(watchEvents)
    .where(lt(watchEvents.startedAt, cutoff))
    .returning({ id: watchEvents.id });
  const logs = await deps.db
    .delete(recommendationLogs)
    .where(lt(recommendationLogs.createdAt, cutoff))
    .returning({ id: recommendationLogs.id });
  const summary = { watchEvents: events.length, recommendationLogs: logs.length };
  if (summary.watchEvents + summary.recommendationLogs > 0) {
    deps.log.info(summary, '1年を過ぎた再生の記録を消した');
  }
  return summary;
}

/**
 * 維持の時刻の片づけをすべて行う。どれかが失敗しても、ログに記録して残りは続ける。
 *
 * @param deps - DB、ログ、現在時刻、archiveのルート
 */
export async function runHousekeeping(
  deps: Pick<Deps, 'db' | 'log' | 'now' | 'archiveRoot'>,
): Promise<void> {
  await pruneVanishedPrograms(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '番組情報から消えた番組の片づけに失敗した');
  });
  await prunePastPrograms(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '放送が済んだ番組の片づけに失敗した');
  });
  await pruneHistory(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '履歴の片づけに失敗した');
  });
  await pruneViewingLogs(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '再生の記録の片づけに失敗した');
  });
  await sweepOrphanCaptureFiles(deps).catch((error: unknown) => {
    deps.log.error({ err: error }, '行のないキャプチャのファイルの片づけに失敗した');
  });
}
