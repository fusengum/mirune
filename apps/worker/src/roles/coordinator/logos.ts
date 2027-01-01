/**
 * 局ロゴの収集（logosキュー）。
 *
 * 電波（transport_group）ごとに1本ずつ、放送のTSをmirakc-arib collect-logosに流し、ロゴをstation_logosに入れる。
 * 全録の局の電波は、全録の録画の切り出し（チューナーを使わない）から、それ以外は予約・視聴用（mirakc B）の受信から。
 * Bの受信は番組情報の収集と取り合うので、その時刻を避ける（logo-schedule.ts）。
 *
 * キューは`logos`、ペイロードは`@mirune/shared/queue`の`logosPayloadSchema`。ジョブを積むのはcoordinatorの定期の処理と、
 * 管理コマンド。同時に1つだけ動かす（Redisのロック）。受信できなかった・時間切れの電波は記録して、次の機会に
 * 集め直す。ジョブ自体は失敗にしない（結果を返して終わる）。
 *
 * @see docs/design/epg-sources.md §2.3
 * @module
 */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { isNotNull, sql } from 'drizzle-orm';
import { logoDisplayRank } from '@mirune/shared/domain';
import { type Database, channels, stationLogos } from '@mirune/shared/db';
import { MirakcApiError, recorderName } from '@mirune/shared/mirakc';
import { type LogosPayload, redisKeys } from '@mirune/shared/queue';
import { type CollectLogosEnd, collectLogos } from '../../adapters/collect-logos';
import { HttpStatusError, openStream } from '../../adapters/http-download';
import type { Deps } from './deps';
import { B_EPG_FEED_DIR } from './epg-b-feed';
import { usableForB } from './epg-import';
import {
  LOGO_TIMEOUT_MS,
  type LogoAttempt,
  type LogoAttemptOutcome,
  LogoTracker,
  type WantedLogo,
  isLogoGroupDue,
  overlapsBroadcastCollection,
} from './logo-schedule';
import { tryAcquireLock } from './lock';

/** 局（channels）の行 */
type Channel = typeof channels.$inferSelect;

/** 収集のロックの期限（ミリ秒）。期限の1/3ごとに延ばす */
const LOCK_TTL_MS = 60_000;
/** 受信を始めるまで（Bが受信を始めて応答を返すまで）の上限 */
const OPEN_TIMEOUT_MS = 60_000;
/** 全録の録画の切り出しから取るとき、1周（約10分）が入る長さの目安 */
const MIN_RECORD_MS = 10 * 60_000;
/** 全録の録画は、収集に使う候補をこの数まで順に試す */
const MAX_RECORD_CANDIDATES = 3;

/** 局ロゴを集める1つの電波 */
export interface LogoGroup {
  /** 電波のグループの名前（channels.transport_group） */
  transportGroup: string;
  /** 放送の種類（地デジ、BSなど） */
  type: Channel['type'];
  /** 物理チャンネル（Bの受信に使う） */
  channel: string;
  /** 全録している局があれば、その1つ（録画の切り出しから集める） */
  timeshiftChannel: Channel | null;
  /** この電波の局（ロゴのIDが分かっているもの） */
  channels: Channel[];
  /** この電波の局が持つロゴ（重複なし） */
  wanted: WantedLogo[];
}

/**
 * 局ロゴのIDが分かっている局を、電波ごとにまとめる。
 *
 * @param db DB
 * @returns 電波ごとのまとまり
 */
export async function loadLogoGroups(db: Database): Promise<LogoGroup[]> {
  const rows = await db
    .select()
    .from(channels)
    .where(isNotNull(channels.logoId))
    .orderBy(channels.sortOrder, channels.id);
  const groups = new Map<string, LogoGroup>();
  for (const channel of rows) {
    if (channel.logoId === null) continue;
    let group = groups.get(channel.transportGroup);
    if (group === undefined) {
      group = {
        transportGroup: channel.transportGroup,
        type: channel.type,
        channel: channel.channel,
        timeshiftChannel: null,
        channels: [],
        wanted: [],
      };
      groups.set(channel.transportGroup, group);
    }
    group.channels.push(channel);
    if (channel.timeshiftEnabled) group.timeshiftChannel ??= channel;
    if (
      !group.wanted.some((w) => w.networkId === channel.networkId && w.logoId === channel.logoId)
    ) {
      group.wanted.push({ networkId: channel.networkId, logoId: channel.logoId });
    }
  }
  return [...groups.values()];
}

/** 電波ごとの、集める時期を決めるための状態 */
export interface LogoGroupStatus {
  /** 対象の電波 */
  group: LogoGroup;
  /** 表示向けの種類がそろっていないロゴがある */
  missing: boolean;
  /** 最後に集めに行った時刻（エポックミリ秒）。記録がなければnull */
  lastAt: number | null;
  /** 最後に集めに行った結果。記録がなければnull */
  lastOutcome: LogoAttemptOutcome | null;
}

/**
 * この電波の局が持つロゴのうち、表示向けの種類が1つもないものがあるか。
 *
 * @param group 対象の電波
 * @param logos 保存済みのロゴ（ネットワーク、ロゴの番号、種類）
 * @returns 足りないロゴがあればtrue
 */
export function hasMissingLogo(
  group: LogoGroup,
  logos: readonly { networkId: number; logoId: number; logoType: number }[],
): boolean {
  return group.wanted.some(
    (w) =>
      !logos.some(
        (l) =>
          l.networkId === w.networkId &&
          l.logoId === w.logoId &&
          logoDisplayRank(l.logoType) !== null,
      ),
  );
}

/**
 * Redisに記録した、電波ごとの最後の収集の結果を読む。
 *
 * @param deps coordinatorの依存
 * @returns 電波のグループ名ごとの記録。壊れた記録は含めない
 */
async function loadAttempts(deps: Deps): Promise<Map<string, LogoAttempt>> {
  const raw = await deps.redis.hgetall(redisKeys.logoAttempts);
  const attempts = new Map<string, LogoAttempt>();
  for (const [group, value] of Object.entries(raw)) {
    try {
      const parsed = JSON.parse(value) as Partial<LogoAttempt>;
      if (typeof parsed.at === 'number' && typeof parsed.outcome === 'string') {
        attempts.set(group, { at: parsed.at, outcome: parsed.outcome });
      }
    } catch {
      // 壊れた記録は、なかったものとして扱う
    }
  }
  return attempts;
}

/**
 * 電波ごとの収集の結果をRedisに記録する。
 *
 * @param deps coordinatorの依存
 * @param group 電波のグループ名
 * @param outcome 収集の結果
 */
async function recordAttempt(deps: Deps, group: string, outcome: LogoAttemptOutcome) {
  const attempt: LogoAttempt = { at: deps.now().getTime(), outcome };
  await deps.redis.hset(redisKeys.logoAttempts, group, JSON.stringify(attempt));
}

/**
 * 電波ごとの状態：足りないロゴがあるか、最後に集めに行ったのはいつか。
 *
 * @param deps coordinatorの依存
 * @param groups 電波のまとまり
 * @returns 電波ごとの状態
 */
export async function loadLogoStatuses(
  deps: Deps,
  groups: LogoGroup[],
): Promise<LogoGroupStatus[]> {
  const [logos, attempts] = await Promise.all([
    deps.db
      .select({
        networkId: stationLogos.networkId,
        logoId: stationLogos.logoId,
        logoType: stationLogos.logoType,
        collectedAt: stationLogos.collectedAt,
      })
      .from(stationLogos),
    loadAttempts(deps),
  ]);
  return groups.map((group) => {
    const attempt = attempts.get(group.transportGroup) ?? null;
    const missing = hasMissingLogo(group, logos);
    let latest: number | null = null;
    for (const l of logos) {
      if (group.wanted.some((w) => w.networkId === l.networkId && w.logoId === l.logoId)) {
        latest = Math.max(latest ?? 0, l.collectedAt.getTime());
      }
    }
    // Redisの記録がなくなっても、DBに集めた日時があればそれを使う（集め直しを続けないため）
    const lastAt = Math.max(attempt?.at ?? 0, latest ?? 0);
    return {
      group,
      missing,
      lastAt: lastAt === 0 ? null : lastAt,
      lastOutcome: attempt === null || attempt.at < lastAt ? null : attempt.outcome,
    };
  });
}

/**
 * Bのチューナーが要るか。全録の局を含む電波は録画の切り出しから、それ以外はBの受信から集める。
 *
 * @param group 対象の電波
 * @returns Bの受信から集めるならtrue
 */
const needsTuner = (group: LogoGroup) => group.timeshiftChannel === null;

/**
 * mirakc Bのジョブ（番組情報の収集など）を見たら、しばらくBの受信を使わない間（docs/design/epg-sources.md §2.3）。
 * ジョブは電波を1つずつ受けるので、合間に読むと見えない。局ロゴの収集（優先度0）はジョブ（−1）からチューナーを奪い、
 * mirakcはチューナーを取れない電波でその回の収集をやめるので、ジョブの間は始めない
 */
export const B_JOB_HOLD_MS = 10 * 60_000;

/**
 * mirakc Bでジョブが動いているか。いま使っている利用者に`job:`がいる、B_JOB_HOLD_MSの間に見た、または
 * 番組情報のジョブのcommand（mirune-collect-eits）がB_JOB_HOLD_MSの間に動いたマーカー（job-seen）がある。
 *
 * @param deps coordinatorの依存
 * @returns ジョブが動いている（またはB_JOB_HOLD_MSの間に動いた）ならtrue
 */
export async function bJobActive(deps: Deps): Promise<boolean> {
  const { clientB, redis, log } = deps;
  if (clientB === undefined) return false;
  if ((await redis.exists(redisKeys.logosBJobSeen)) === 1) return true;
  if (deps.mirakcBStateDir !== undefined) {
    const seen = await stat(join(deps.mirakcBStateDir, B_EPG_FEED_DIR, 'job-seen')).catch(
      () => null,
    );
    if (seen !== null && deps.now().getTime() - seen.mtimeMs < B_JOB_HOLD_MS) return true;
  }
  let tuners: Awaited<ReturnType<typeof clientB.getTuners>>;
  try {
    tuners = await clientB.getTuners();
  } catch {
    // 読めなければ、受けられるかの確かめ（usableForB）に任せる
    return false;
  }
  const job = tuners
    .flatMap((tuner) => tuner.users ?? [])
    .find((user) => user.id.startsWith('job:'));
  if (job === undefined) return false;
  await redis.set(redisKeys.logosBJobSeen, job.id, 'PX', B_JOB_HOLD_MS);
  log.debug({ job: job.id }, '予約・視聴用の受信でジョブが動いているので、局ロゴの収集を見送った');
  return true;
}

/**
 * 次に集める電波を選ぶ。集めに行く時期の電波のうち、チューナーを使わないもの（全録の録画の切り出し）を先に、
 * 次にBの受信を使うもの（受けられる種類で、Bの収集と重ならない時刻、かつBでジョブが動いていないときのみ）を、古い順に。
 *
 * @param deps coordinatorの依存
 * @param statuses 電波ごとの状態
 * @returns 次に集める電波。なければnull
 */
export async function pickDueGroup(
  deps: Deps,
  statuses: LogoGroupStatus[],
): Promise<LogoGroup | null> {
  const now = deps.now();
  const due = statuses
    .filter((s) =>
      isLogoGroupDue({
        missing: s.missing,
        lastAt: s.lastAt,
        lastOutcome: s.lastOutcome,
        now: now.getTime(),
      }),
    )
    .sort(
      (a, b) =>
        Number(needsTuner(a.group)) - Number(needsTuner(b.group)) ||
        (a.lastAt ?? 0) - (b.lastAt ?? 0),
    );
  let jobActive: boolean | undefined;
  for (const { group } of due) {
    if (!needsTuner(group)) return group;
    if (overlapsBroadcastCollection(now, LOGO_TIMEOUT_MS)) continue;
    const first = group.channels[0];
    if (first === undefined) continue;
    if ((await usableForB(deps, [first])).length === 0) continue;
    jobActive ??= await bJobActive(deps);
    if (jobActive) return null;
    return group;
  }
  return null;
}

/**
 * ロゴを保存する。同じ種類のロゴがあれば、版・画像・集めた日時を更新する。
 *
 * @param db DB
 * @param logo 受け取ったロゴ（PNG）
 * @param at 集めた日時
 */
async function upsertLogo(
  db: Database,
  logo: { networkId: number; logoId: number; type: number; version: number; png: Buffer },
  at: Date,
): Promise<void> {
  await db
    .insert(stationLogos)
    .values({
      networkId: logo.networkId,
      logoId: logo.logoId,
      logoType: logo.type,
      logoVersion: logo.version,
      png: logo.png,
      collectedAt: at,
    })
    .onConflictDoUpdate({
      target: [stationLogos.networkId, stationLogos.logoId, stationLogos.logoType],
      set: {
        logoVersion: sql`excluded.logo_version`,
        png: sql`excluded.png`,
        collectedAt: sql`excluded.collected_at`,
      },
    });
}

/** 1つの電波を集めた結果 */
export interface CollectGroupSummary {
  /** 電波のグループ名 */
  transportGroup: string;
  /** 集めた結果 */
  outcome: LogoAttemptOutcome;
  /** 保存したロゴの数（この回に初めて届いたもの。種類と版の組） */
  saved: number;
  /** 表示向けの種類が届かなかったロゴの数 */
  missing: number;
  /** 取った元。全録の録画の切り出し（`timeshift`）か、予約・視聴用の受信（`reserve`） */
  source: 'timeshift' | 'reserve';
  /** 最後の入力の終わり方。入力を開けなければ`unavailable` */
  end: CollectLogosEnd | 'unavailable';
  /** 集めるのにかかった時間（ミリ秒） */
  elapsedMs: number;
}

/** 1つの電波を集めるときの共通の入力 */
interface CollectContext {
  deps: Deps;
  /** mirakc-aribの実行ファイルのパス */
  mirakcArib: string;
  /** 中断のシグナル（ロックを失ったとき、止めるとき） */
  signal: AbortSignal;
  /** 1つの電波を受ける時間の上限 */
  timeoutMs: number;
}

/**
 * 受信のURLを順に返す。全録の録画は、1周が入りそうな新しいものから最大3本。
 *
 * @param deps coordinatorの依存
 * @param group 対象の電波
 * @returns 試す順のURL
 */
async function* sourceUrls(deps: Deps, group: LogoGroup): AsyncGenerator<URL> {
  const { client, clientB } = deps;
  if (group.timeshiftChannel !== null) {
    const recorder = recorderName(group.timeshiftChannel.mirakcServiceId);
    const records = (await client.getRecords(recorder))
      .filter((r) => !r.recording)
      .sort(
        (a, b) =>
          Number(b.duration >= MIN_RECORD_MS) - Number(a.duration >= MIN_RECORD_MS) ||
          b.startTime - a.startTime,
      )
      .slice(0, MAX_RECORD_CANDIDATES);
    for (const record of records) yield client.recordStreamUrl(recorder, record.id);
    return;
  }
  if (clientB === undefined) return;
  // 復号は付けない（地デジのCDTは暗号化されていない。Bに復号はない）
  yield clientB.channelStreamUrl(group.type, group.channel, {
    decode: false,
  });
}

/**
 * 1つの電波のロゴを集める。ロックは呼び出し側が持つ。
 *
 * @param ctx 依存、mirakc-aribのパス、中断のシグナル、時間の上限
 * @param group 集める電波
 * @returns 集めた結果
 */
async function collectOne(ctx: CollectContext, group: LogoGroup): Promise<CollectGroupSummary> {
  const { deps, mirakcArib, signal } = ctx;
  const { db, log } = deps;
  const startedAt = Date.now();
  const tracker = new LogoTracker(group.wanted);
  const source: CollectGroupSummary['source'] = needsTuner(group) ? 'reserve' : 'timeshift';
  let saved = 0;
  let lastEnd: CollectLogosEnd | 'unavailable' = 'unavailable';
  let timedOut = false;

  try {
    for await (const url of sourceUrls(deps, group)) {
      const remaining = ctx.timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        timedOut = true;
        break;
      }
      const opening = new AbortController();
      const openTimer = setTimeout(() => {
        opening.abort();
      }, OPEN_TIMEOUT_MS);
      const onAbort = () => {
        opening.abort();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      let input: IncomingMessage;
      try {
        input = await openStream(url, opening.signal);
      } catch (error) {
        // チューナーを取れない（503）、局がまだ受信できない（404）など。次の候補へ
        const reason = error instanceof HttpStatusError ? `HTTP ${error.status}` : String(error);
        log.info({ group: group.transportGroup, reason }, '局ロゴの入力を開けなかった');
        continue;
      } finally {
        clearTimeout(openTimer);
        signal.removeEventListener('abort', onAbort);
      }
      const result = await collectLogos({
        command: mirakcArib,
        input,
        timeoutMs: remaining,
        signal,
        onLogo: async (logo) => {
          if (tracker.add(logo)) {
            await upsertLogo(db, logo, deps.now());
            saved += 1;
          }
          return tracker.complete;
        },
      });
      lastEnd = result.end;
      if (result.end === 'timeout') timedOut = true;
      if (result.exitCode !== 0 && result.end === 'eof') {
        log.warn(
          {
            group: group.transportGroup,
            exitCode: result.exitCode,
            stderr: result.stderrTail.trim(),
          },
          'collect-logosが失敗した',
        );
      }
      if (tracker.complete || signal.aborted) break;
    }
  } catch (error) {
    if (!(error instanceof MirakcApiError)) throw error;
    // 全録の録画の一覧を読めない（その局がまだ録画されていない）。次の機会にやり直す
    log.info({ group: group.transportGroup, reason: error.message }, '局ロゴの入力を開けなかった');
  }

  const outcome: LogoAttemptOutcome = tracker.complete
    ? 'complete'
    : timedOut || lastEnd === 'eof'
      ? 'timeout'
      : 'unavailable';
  const summary: CollectGroupSummary = {
    transportGroup: group.transportGroup,
    outcome,
    saved,
    missing: tracker.missingCount,
    source,
    end: lastEnd,
    elapsedMs: Date.now() - startedAt,
  };
  // 中断（ロックを失った・止める）は、次の機会にすぐやり直せるよう記録しない
  if (!signal.aborted) await recordAttempt(deps, group.transportGroup, outcome);
  log.info(summary, outcome === 'complete' ? '局ロゴを集めた' : '局ロゴを集めきれなかった');
  return summary;
}

/** {@link runLogosJob}の結果 */
export interface LogosJobResult {
  /** 集めた電波。何もしなかったらnull */
  summary: CollectGroupSummary | null;
  /** 何もしなかった理由。ツールがない、ロックが取れない、集める時期の電波がない、指定の電波がない */
  skipped?: 'no-tool' | 'locked' | 'not-due' | 'unknown-group';
}

/**
 * 局ロゴの収集ジョブ。transportGroupがあればその電波を、なければ集めに行く時期の電波を1つ集める。
 * 同時に1つだけ（Redisのロック）。ロックは収集の間、更新し続ける。失えば、収集を止める。
 *
 * @param deps coordinatorの依存
 * @param payload 集める電波（`transportGroup`がnullなら集める時期の電波を選ぶ）
 * @param options 1つの電波を受ける時間の上限（ミリ秒）
 * @returns 集めた結果。何もしなかったときは理由付き
 */
export async function runLogosJob(
  deps: Deps,
  payload: LogosPayload,
  options: { timeoutMs?: number } = {},
): Promise<LogosJobResult> {
  const { redis, log } = deps;
  if (deps.mirakcAribPath === undefined) {
    log.debug('mirakc-aribがないので、局ロゴは集めない');
    return { summary: null, skipped: 'no-tool' };
  }
  const lock = await tryAcquireLock(redis, 'logos', LOCK_TTL_MS, redisKeys.logosLock);
  if (lock === null) {
    log.debug('局ロゴの収集は別の処理が動いているので飛ばした');
    return { summary: null, skipped: 'locked' };
  }
  const controller = new AbortController();
  const renewer = setInterval(() => {
    lock
      .renew()
      .then((kept) => {
        if (!kept) controller.abort();
      })
      .catch(() => {
        controller.abort();
      });
  }, LOCK_TTL_MS / 3);
  try {
    const groups = await loadLogoGroups(deps.db);
    let target: LogoGroup | null | undefined;
    if (payload.transportGroup === null) {
      target = await pickDueGroup(deps, await loadLogoStatuses(deps, groups));
      if (target === null) return { summary: null, skipped: 'not-due' };
    } else {
      target = groups.find((g) => g.transportGroup === payload.transportGroup);
      if (target === undefined) {
        log.warn(
          { group: payload.transportGroup },
          '局ロゴを集める電波が見つからない（局ロゴのIDのある局がない）',
        );
        return { summary: null, skipped: 'unknown-group' };
      }
    }
    const summary = await collectOne(
      {
        deps,
        mirakcArib: deps.mirakcAribPath,
        signal: controller.signal,
        timeoutMs: options.timeoutMs ?? LOGO_TIMEOUT_MS,
      },
      target,
    );
    return { summary };
  } finally {
    clearInterval(renewer);
    await lock.release().catch(() => undefined);
  }
}
