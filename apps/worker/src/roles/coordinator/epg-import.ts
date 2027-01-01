/**
 * 番組情報（EPG）の局ごとの取り込み。mirakcの番組情報を`programs`に入れる。
 *
 * - キュー：`epg`（ペイロードは`@mirune/shared/queue`の`epgPayloadSchema`。`serviceId`が`null`なら全局）
 * - ジョブを積む側：coordinator（定期の取り込みと、mirakcの`epg.programs-updated`イベント）
 * - 読む元：全録の局はmirakc A。それ以外の局は、ネットワーク越しのマシンがその局を持っていればそのマシンの番組情報
 *   （チューナーを使わない）、なければ予約・視聴用のmirakc B
 * - 失敗：1局の失敗は記録して続ける。マシンやBが応えないときは、読めた分だけ取り込む（全録ではないので、止まっても録画は続く）。
 *   番組の延長で終わりが変わるのでupsertする。同じ内容は書き直さないので、何度実行しても同じ結果になる（冪等）
 *
 * @see docs/design/epg-sources.md §2
 * @module
 */
import { type SQL, and, asc, eq, gt, inArray, isNotNull, isNull, lte, ne, sql } from 'drizzle-orm';
import {
  SAME_BROADCAST_WINDOW_MS,
  UNNAMED_PROGRAM_NAME,
  normalizeLogoId,
  tunerChannelTypes,
} from '@mirune/shared/domain';
import {
  backfillSeries,
  channels,
  programs,
  readSetting,
  reservations,
  resolveSeries,
  tunerHosts,
  tuners,
  upsertBroadcastPrograms,
} from '@mirune/shared/db';
import {
  MirakcApiError,
  type MirakcClient,
  type MirakcProgram,
  fetchUpstreamPrograms,
} from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import type { Deps } from './deps';
import { writeBEpgFeed } from './epg-b-feed';
import { programInfoValues } from './program-info';

/** `channels`の1行 */
type Channel = typeof channels.$inferSelect;
/** 開始と長さが決まっている番組 */
type TimedProgram = Omit<MirakcProgram, 'startAt' | 'duration'> & {
  startAt: number;
  duration: number;
};

/**
 * 例外から、ログに出す理由の文字列を取り出す。
 *
 * @param error - 例外
 * @returns 理由の文字列
 */
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** {@link importEpg}の結果 */
export interface EpgImportSummary {
  /** 取り込んだ番組の数 */
  total: number;
  /** mirakc Aから取り込んだ番組の数 */
  fromA: number;
  /** ネットワーク越しのマシン（Mirakurun・mirakc）の番組情報から取り込んだ番組の数 */
  fromUpstream: number;
  /** 予約・視聴用のmirakc Bから取り込んだ番組の数 */
  fromB: number;
  /** Bから取り込むはずだったが、Bを使えなかったので飛ばした局の数 */
  skippedB: number;
  /** 番組情報を読めなかったネットワーク越しのマシンの数 */
  upstreamDown: number;
}

/**
 * 番組情報（局ごと）を`programs`に取り込む。
 * 全録の局はmirakc Aから読む。それ以外の局は（設定`epg.import_scope`が`all`なら）、ネットワーク越しのマシンがその局を
 * 持っていればそのマシンの番組情報から（チューナーを使わない）、なければ予約・視聴用のmirakc Bから読む。
 * マシンやBがない、または応えないときは、読めた分だけ取り込み、失敗にはしない（全録ではないので、止まっても録画は続く）。
 * 番組の延長で終わりが変わるのでupsertする。番組情報から消えた番組は、録画があるので消さない。
 * 局・番組ID・開始の事実は録画のときに作られた行を変えない。
 *
 * @param deps - coordinatorの依存
 * @param serviceId - 取り込む局のmirakcのサービスID。`null`なら全局
 * @returns 取り込んだ番組の数
 */
export async function importEpg(deps: Deps, serviceId: number | null): Promise<EpgImportSummary> {
  const { db, client, clientB, log } = deps;
  const rows = await db
    .select()
    .from(channels)
    .where(serviceId === null ? undefined : eq(channels.mirakcServiceId, serviceId));
  const scope = await readSetting(db, 'epg.import_scope');
  const fromAChannels = rows.filter((channel) => channel.timeshiftEnabled);
  const fromBChannels = scope === 'all' ? rows.filter((channel) => !channel.timeshiftEnabled) : [];

  const summary: EpgImportSummary = {
    total: 0,
    fromA: 0,
    fromUpstream: 0,
    fromB: 0,
    skippedB: 0,
    upstreamDown: 0,
  };

  if (serviceId === null) {
    // リモコンのキー（3桁の番号の元）と局ロゴのIDは、局の一覧から埋める。番組情報とは別に、失敗しても続ける
    await syncServiceAttributes(deps, client, 'A', rows);
  }
  for (const channel of fromAChannels) {
    try {
      const n = await upsertPrograms(
        deps,
        channel,
        await client.getServicePrograms(channel.mirakcServiceId),
      );
      summary.fromA += n;
    } catch (error) {
      // 1局が失敗しても他の局は続ける（mirakc Aは全録していない局を404で返す）
      log.warn({ channel: channel.name, reason: reasonOf(error) }, '番組情報を取り込めなかった');
    }
  }

  let upstream = new Map<number, MirakcProgram[]>();
  let fromBRest = fromBChannels;
  if (serviceId === null && fromBChannels.length > 0) {
    ({ rest: fromBRest, upstream } = await importFromUpstream(deps, fromBChannels, summary));
    await rememberUpstreamServed(
      deps,
      fromBChannels.filter((channel) => !fromBRest.includes(channel)),
    );
  } else if (fromBChannels.length > 0) {
    // 局ごとの取り込み（mirakcのイベント）では、マシンの全局分は読まない（10分ごとの取り込みで読む）。
    // マシンから取り込んでいる局は、Bの通知でもBから読まない（Bの番組はマシンの番組をコピーしたもので、
    // 解像度などが欠ける。docs/design/epg-sources.md §2.2）
    const served = await loadUpstreamServed(deps);
    fromBRest = fromBChannels.filter((channel) => !served.has(channel.mirakcServiceId));
  }

  let fromBGuide: Channel[] = [];
  if (fromBRest.length > 0) {
    const usable = await usableForB(deps, fromBChannels);
    const usableRest = usable.filter((channel) => fromBRest.includes(channel));
    summary.skippedB = fromBRest.length - usableRest.length;
    fromBGuide = usableRest;
    if (clientB !== undefined && usable.length > 0) {
      if (serviceId === null) await syncServiceAttributes(deps, clientB, 'B', usable);
      for (const channel of usableRest) {
        try {
          const list = await clientB.getServicePrograms(channel.mirakcServiceId);
          summary.fromB += await upsertPrograms(deps, channel, list);
        } catch (error) {
          // Bはチューナーが空いたときに局を順に受信して集めるので、まだ集まっていない局は404になる
          const notYet = error instanceof MirakcApiError && error.status === 404;
          log[notYet ? 'debug' : 'warn'](
            { channel: channel.name, reason: reasonOf(error) },
            notYet
              ? '予約・視聴用の受信に、この局の番組情報はまだない'
              : '番組情報を取り込めなかった（B）',
          );
        }
      }
    }
  }

  summary.total = summary.fromA + summary.fromUpstream + summary.fromB;
  try {
    const filled = await fillSharedPrograms(db, deps.now());
    if (filled > 0) log.debug({ filled }, 'イベント共有の番組に、本チャンネルの番組の内容を写した');
  } catch (error) {
    log.warn(
      { reason: reasonOf(error) },
      'イベント共有の番組に、本チャンネルの番組の内容を写せなかった',
    );
  }
  if (serviceId === null) {
    log.info({ ...summary }, '番組情報を取り込んだ');
    await feedB(deps, upstream, fromBGuide);
    await judgePendingSeries(deps);
  }
  return summary;
}

/** マシンから取り込んだ局を覚えておく期間（ミリ秒。10分ごとの取り込みが2回飛んでも残る） */
const UPSTREAM_SERVED_TTL_MS = 30 * 60_000;

/**
 * マシンから取り込んだ局をRedisに覚える。
 *
 * @param deps - coordinatorの依存
 * @param served - マシンから取り込んだ局
 */
async function rememberUpstreamServed(deps: Deps, served: Channel[]): Promise<void> {
  await deps.redis.set(
    redisKeys.epgUpstreamServed,
    JSON.stringify(served.map((channel) => channel.mirakcServiceId)),
    'PX',
    UPSTREAM_SERVED_TTL_MS,
  );
}

/**
 * マシンから取り込んだ局をRedisから読む。
 *
 * @param deps - coordinatorの依存
 * @returns 局のmirakcのサービスID。覚えていなければ空
 */
async function loadUpstreamServed(deps: Deps): Promise<Set<number>> {
  const raw = await deps.redis.get(redisKeys.epgUpstreamServed);
  if (raw === null) return new Set();
  try {
    const ids: unknown = JSON.parse(raw);
    return new Set(
      Array.isArray(ids) ? ids.filter((id): id is number => typeof id === 'number') : [],
    );
  } catch {
    return new Set();
  }
}

/** Bに登録してある（これから登録する）予約の状態 */
const ACTIVE_RESERVATION_STATUSES = [
  'pending',
  'waiting_epg',
  'scheduled',
  'rescheduling',
  'recording',
] as const;

/**
 * mirakc Bの番組情報のジョブに渡すファイルを書く。受ける電波は、予約がある局と、
 * 番組表をBから取る局を含むもの。書けなくても取り込みは成功のまま（Bは今の番組情報を使い続ける）。
 *
 * @param deps - coordinatorの依存
 * @param upstream - ネットワーク越しのマシンの番組（局のID、番組）
 * @param fromBGuide - 番組表をBから取る局
 * @see docs/design/epg-sources.md §2.2
 */
async function feedB(
  deps: Deps,
  upstream: ReadonlyMap<number, readonly MirakcProgram[]>,
  fromBGuide: Channel[],
): Promise<void> {
  const { db, log } = deps;
  if (deps.clientB === undefined || deps.mirakcBStateDir === undefined) return;
  try {
    const reserved = await db
      .select({ id: channels.mirakcServiceId })
      .from(reservations)
      .innerJoin(channels, eq(channels.id, reservations.channelId))
      .where(
        and(
          eq(reservations.backend, 'mirakc'),
          inArray(reservations.status, [...ACTIVE_RESERVATION_STATUSES]),
          gt(reservations.endAt, deps.now()),
        ),
      );
    const collectServiceIds = new Set([
      ...reserved.map((row) => row.id),
      ...fromBGuide.map((channel) => channel.mirakcServiceId),
    ]);
    const result = await writeBEpgFeed(deps, { upstream, collectServiceIds });
    if (result !== null) log.debug({ ...result }, '予約・視聴用の受信に渡す番組情報を書いた');
  } catch (error) {
    log.warn({ reason: reasonOf(error) }, '予約・視聴用の受信に渡す番組情報を書けなかった');
  }
}

/**
 * ネットワーク越しのマシン（IDの順）の番組情報から、持っている局を取り込む。マシンごとに1回で全局分を読む。
 *
 * @param deps - coordinatorの依存
 * @param wanted - 取り込みたい局
 * @param summary - 結果を書き込む要約
 * @returns 取り込めなかった局（どのマシンも持たない、マシンが応えない。Bから読む）と、マシンの番組（局のID、番組）
 */
async function importFromUpstream(
  deps: Deps,
  wanted: Channel[],
  summary: EpgImportSummary,
): Promise<{ rest: Channel[]; upstream: Map<number, MirakcProgram[]> }> {
  const { db, log } = deps;
  const hosts = await db
    .select({ id: tunerHosts.id, name: tunerHosts.name, baseUrl: tunerHosts.baseUrl })
    .from(tunerHosts)
    .where(and(ne(tunerHosts.kind, 'local'), isNotNull(tunerHosts.baseUrl)))
    .orderBy(asc(tunerHosts.id));
  const read = deps.fetchUpstreamPrograms ?? fetchUpstreamPrograms;
  // マシンの番組（局のID → 番組）。2台以上が持つ局は先のマシンの分。Bに渡す番組情報にも使う（局の行がない局も含む）
  const merged = new Map<number, MirakcProgram[]>();
  let rest = wanted;
  for (const host of hosts) {
    if (host.baseUrl === null) continue;
    let upstream: Awaited<ReturnType<typeof fetchUpstreamPrograms>>;
    try {
      upstream = await read(host.baseUrl);
    } catch (error) {
      summary.upstreamDown += 1;
      log.warn(
        { host: host.name, reason: reasonOf(error) },
        'ネットワーク越しのマシンの番組情報を読めなかった。このマシンの局は、予約・視聴用の受信から取り込む',
      );
      continue;
    }
    if (upstream.invalid > 0) {
      log.warn({ host: host.name, invalid: upstream.invalid }, '形の合わない番組を除いた');
    }
    for (const [key, list] of upstream.byService) {
      if (!merged.has(key)) merged.set(key, list);
    }
    const left: Channel[] = [];
    for (const channel of rest) {
      const list = upstream.byService.get(channel.mirakcServiceId);
      if (list === undefined || list.length === 0) {
        left.push(channel);
        continue;
      }
      try {
        summary.fromUpstream += await upsertPrograms(deps, channel, list);
      } catch (error) {
        log.warn(
          { channel: channel.name, host: host.name, reason: reasonOf(error) },
          '番組情報を取り込めなかった（ネットワーク越しのマシン）',
        );
        left.push(channel);
      }
    }
    rest = left;
  }
  return { rest, upstream: merged };
}

/** 1回の取り込みで拾い直す回数の上限（2,000本ずつ、最大10回） */
const SERIES_BACKFILL_ROUNDS = 10;

/**
 * まだシリーズを判定していない番組を判定する。録画の突き合わせが作った番組（番組情報の取り込みより先に録画が終わったもの）と、
 * シリーズの判定ができる前に取り込んだ番組が対象。失敗しても取り込みは成功のまま（次の回に拾う）。
 *
 * @param deps - DBとログ
 * @returns 判定した番組の数
 */
export async function judgePendingSeries(deps: Pick<Deps, 'db' | 'log'>): Promise<number> {
  const { db, log } = deps;
  let total = 0;
  try {
    for (let round = 0; round < SERIES_BACKFILL_ROUNDS; round += 1) {
      const n = await backfillSeries(db, 2000);
      total += n;
      if (n < 2000) break;
    }
  } catch (error) {
    log.warn({ reason: reasonOf(error) }, 'シリーズの判定を拾い直せなかった');
  }
  if (total > 0) log.info({ total }, 'シリーズをまだ判定していない番組を判定した');
  return total;
}

/**
 * Bから取り込める局に絞る。Bがない・応えない・Bのチューナーで受けられない種類の局は外す。
 * 応えないときは警告を1回だけ出す（局ごとに繰り返さない）。
 *
 * @param deps - coordinatorの依存
 * @param wanted - 取り込みたい局
 * @returns Bから取り込める局
 */
export async function usableForB(deps: Deps, wanted: Channel[]): Promise<Channel[]> {
  const { db, clientB, log } = deps;
  if (clientB === undefined) return [];
  try {
    await clientB.getVersion();
  } catch (error) {
    log.warn(
      { reason: reasonOf(error) },
      '予約・視聴用の受信が応えない。全録していない局の番組情報は、今回は取り込まない',
    );
    return [];
  }
  const bands = await db
    .select({ band: tuners.band })
    .from(tuners)
    .where(eq(tuners.role, 'reserve'));
  const receivable = new Set(bands.flatMap((tuner) => tunerChannelTypes(tuner)));
  return wanted.filter((channel) => receivable.has(channel.type));
}

/**
 * mirakcのserviceの`remoteControlKeyId`（リモコンのキー）と`logoId`（局ロゴのID）を、局の行にコピーする。違うものだけ更新する。
 * 一覧に値がない局は、すでに入っている値を消さない（`logoId`の0はNHKの正しいIDなので「ない」とは扱わない）。
 *
 * @param deps - coordinatorの依存
 * @param source - 局の一覧を読むmirakcのクライアント
 * @param name - ログに出す、読む元（`A`か`B`）
 * @param rows - 更新する局
 */
async function syncServiceAttributes(
  deps: Deps,
  source: MirakcClient,
  name: 'A' | 'B',
  rows: Channel[],
): Promise<void> {
  const { db, log } = deps;
  try {
    const services = await source.getServices();
    const byId = new Map(services.map((s) => [s.id, s]));
    for (const channel of rows) {
      const service = byId.get(channel.mirakcServiceId);
      if (service === undefined) continue;
      const set: Partial<Pick<Channel, 'remoteControlKeyId' | 'logoId'>> = {};
      const key = service.remoteControlKeyId;
      if (key !== undefined && key !== channel.remoteControlKeyId) set.remoteControlKeyId = key;
      const logoId = normalizeLogoId(service.logoId);
      if (logoId !== null && logoId !== channel.logoId) set.logoId = logoId;
      if (Object.keys(set).length === 0) continue;
      await db.update(channels).set(set).where(eq(channels.id, channel.id));
    }
  } catch (error) {
    log.debug(
      { source: name, reason: reasonOf(error) },
      '局のリモコンのキーと局ロゴのIDを読めなかった',
    );
  }
}

/**
 * イベント共有の番組（番組名なし）の取り込みでは、すでにある値（本チャンネルからコピーしたもの）を残すSQLの式を作る。
 *
 * @param current - すでにある値
 * @param incoming - 取り込む値
 * @returns 更新する値を選ぶSQLの式
 */
const keepShared = (current: SQL, incoming: SQL) =>
  sql`case when excluded.shared_with_program_id is not null and excluded.name = ${UNNAMED_PROGRAM_NAME} then ${current} else ${incoming} end`;

/**
 * 同じ値なら今の値を返すSQLの式を作る（同じ内容の大きい列を、TOASTに書き直さない）。
 *
 * @param current - すでにある値
 * @param incoming - 取り込む値
 * @returns 更新する値を選ぶSQLの式
 */
const keepSame = (current: SQL, incoming: SQL) =>
  sql`case when ${current} is not distinct from ${incoming} then ${current} else ${incoming} end`;

/**
 * 録画が予定の終わりを超えて続いた番組（延長。`reconcile.ts`が番組の終わりを録画の終わりまで延ばした）の終わりを、
 * 取り込みの予定の終わりで戻さない。今の終わりのほうが遅く、その終わりに近い（1分以内の差を除き）録画があるときのみ残す。
 */
const keepExtendedEnd = sql`case when programs.end_at > excluded.end_at and exists (
  select 1 from program_media pm where pm.program_id = programs.id
    and pm.kind = 'broadcast' and pm.recorded_to > excluded.end_at + interval '60 seconds'
) then programs.end_at else excluded.end_at end`;

/**
 * イベント共有の番組に、指している本チャンネルの番組の名前と内容（番組名・説明・詳しい内容・ジャンル。映像と音声は
 * なければ）をコピーする。本チャンネルの番組が変わればコピーし直す。シリーズはコピーしない
 * （同じ番組が2つのシリーズの回にならないように）。
 *
 * @param db - DB
 * @param now - 現在時刻
 * @returns コピーした番組の数
 * @see docs/design/epg-sources.md §2.5
 */
export async function fillSharedPrograms(db: Deps['db'], now: Date): Promise<number> {
  const nowSql = sql`${now.toISOString()}::timestamptz`;
  const result = await db.execute(sql`
    update programs as sub set
      name = main.name,
      description = main.description,
      extended = main.extended,
      genres = main.genres,
      video = coalesce(sub.video, main.video),
      audios = case when sub.audios = '[]'::jsonb then main.audios else sub.audios end,
      updated_at = now()
    from (
      -- 指している番組：放送の番号が一致し、開始の差が24時間未満の行。同じ時刻の番組なので1行に決まる（複数なら最も近い行）
      select s.id as sub_id, (
        select m.id from programs as m
        where m.mirakc_program_id = s.shared_with_program_id
          and abs(extract(epoch from (m.start_at - s.start_at))) < ${SAME_BROADCAST_WINDOW_MS / 1000}
        order by abs(extract(epoch from (m.start_at - s.start_at))), m.id
        limit 1
      ) as main_id
      from programs as s
      where s.shared_with_program_id is not null
        -- 終わって24時間を過ぎた番組は見直さない（放送済みの行は変わらず、放送済みも消さないので、行数に比例して重くなる）。
        -- end_atには索引がないので、start_atの下限（programs_start_at_idx）も付けて範囲を絞る
        and s.end_at > ${nowSql} - interval '24 hours'
        and s.start_at > ${nowSql} - interval '72 hours'
    ) as pair
    join programs as main on main.id = pair.main_id
    where sub.id = pair.sub_id
      and main.shared_with_program_id is null
      and main.name <> ${UNNAMED_PROGRAM_NAME}
      and (sub.name, sub.description, sub.extended, sub.genres)
        is distinct from (main.name, main.description, main.extended, main.genres)
    returning sub.id
  `);
  return result.length;
}

/** 同じ放送の行に当たったときに更新する項目（番組情報の取り込み） */
const epgUpdateSet = {
  startAt: sql`excluded.start_at`,
  endAt: keepExtendedEnd,
  durationMs: sql`(extract(epoch from (${keepExtendedEnd} - excluded.start_at)) * 1000)::integer`,
  // イベント共有の番組（番組名なし）は、本チャンネルからコピーした名前と内容を残す（fillSharedPrograms）
  name: keepShared(sql`${programs.name}`, sql`excluded.name`),
  description: keepShared(
    sql`${programs.description}`,
    keepSame(sql`${programs.description}`, sql`excluded.description`),
  ),
  extended: keepShared(
    sql`${programs.extended}`,
    keepSame(sql`${programs.extended}`, sql`excluded.extended`),
  ),
  sharedWithProgramId: sql`excluded.shared_with_program_id`,
  video: keepSame(sql`${programs.video}`, sql`excluded.video`),
  genres: keepShared(sql`${programs.genres}`, sql`excluded.genres`),
  audios: keepSame(sql`${programs.audios}`, sql`excluded.audios`),
  eitSeries: sql`excluded.eit_series`,
  seriesId: sql`excluded.series_id`,
  seriesBasis: sql`excluded.series_basis`,
};

/**
 * 番組情報から消えた番組に`missing_since`を付け、また載った番組の`missing_since`を外す。
 * 付けるのは、始まっていなくて、届いた番組のうち最後に始まるもの（`lastStart`）までに始まる番組だけ。
 * それより先は、まだ届いていないだけのことがある。
 *
 * @param db - DB
 * @param channelId - 局のID
 * @param seenIds - 今回届いた番組のID
 * @param now - 現在時刻
 * @param lastStart - 届いた番組のうち最後に始まるものの開始時刻
 * @see docs/design/retention.md §9
 */
async function markMissing(
  db: Deps['db'],
  channelId: number,
  seenIds: number[],
  now: Date,
  lastStart: Date,
): Promise<void> {
  // 配列1つで渡す。IDを並べて渡すと、件数ごとに別のSQLとしてpg_stat_statementsにたまる
  const seen = sql`${`{${seenIds.join(',')}}`}::bigint[]`;
  await db
    .update(programs)
    .set({ missingSince: null })
    .where(
      and(
        eq(programs.channelId, channelId),
        isNotNull(programs.missingSince),
        sql`${programs.id} = any(${seen})`,
      ),
    );
  await db
    .update(programs)
    .set({ missingSince: now })
    .where(
      and(
        eq(programs.channelId, channelId),
        isNull(programs.missingSince),
        gt(programs.startAt, now),
        lte(programs.startAt, lastStart),
        sql`${programs.id} <> all(${seen})`,
      ),
    );
}

/**
 * 1局の番組を`programs`にupsertする。開始や長さが未定の番組は、決まるまで取り込まない。
 * シリーズの判定の結果も番組に結びつける。
 *
 * @param deps - coordinatorの依存
 * @param channel - 局
 * @param all - mirakcが返した番組
 * @returns 取り込んだ番組の数
 */
async function upsertPrograms(deps: Deps, channel: Channel, all: MirakcProgram[]): Promise<number> {
  const { db, now } = deps;
  // 開始や長さが未定の番組（null）は、決まるまで取り込まない
  const list = all.filter((p): p is TimedProgram => p.startAt !== null && p.duration !== null);
  if (list.length === 0) return 0;

  // シリーズの判定：放送の番組情報のシリーズ（eit_series）があればそれ、なければ番組名と局・曜日・時刻（title_slot）。
  // 判定は副作用のない関数（shared/domain/series.ts）。ここは結果をシリーズの行にして番組に結びつける
  const assignments = await resolveSeries(
    db,
    channel.id,
    list.map((program) => ({
      id: program.id,
      channelId: channel.id,
      name: program.name ?? UNNAMED_PROGRAM_NAME,
      startAt: new Date(program.startAt),
      eitSeries: program.series ?? null,
    })),
  );

  const seenAt = now();
  // 番組のIDはMiruneが振る。放送の番号が同じ行を、時刻で同じ放送かどうか決める（upsertBroadcastPrograms。
  // 局ごとのロックの中で、全録の記録の突き合わせと同時に動いても2行にならない）
  const ids = await upsertBroadcastPrograms(
    db,
    channel.id,
    list.map((program) => ({
      mirakcProgramId: program.id,
      values: {
        eventId: program.eventId,
        startAt: new Date(program.startAt),
        endAt: new Date(program.startAt + program.duration),
        durationMs: program.duration,
        name: program.name ?? UNNAMED_PROGRAM_NAME,
        ...programInfoValues(program),
        seriesId: assignments.get(program.id)?.seriesId ?? null,
        seriesBasis: assignments.get(program.id)?.basis ?? null,
      },
    })),
    { now: seenAt, allowUnfinished: true, onMatch: epgUpdateSet },
  );
  const lastStart = new Date(Math.max(...list.map((program) => program.startAt)));
  await markMissing(db, channel.id, ids, seenAt, lastStart);
  return list.length;
}
