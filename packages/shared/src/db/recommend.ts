/**
 * おすすめの材料をDBから集める。
 *
 * 読むだけで書き込まない。atより後の記録は見ないので、過去のある日の状態も作れる（管理コマンドの`recommend eval`）。
 * liveがtrueなら今再生できる番組（`apps/web`のplayableProgramと同じ分け方）、falseなら実体の作られた時刻と消えた時刻から戻す。
 * 点の付け方は`domain/recommend.ts`にある。
 *
 * @see docs/design/recommendations.md §5.1
 * @see docs/design/recommendations.md §5.8
 * @module
 */
import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import {
  type RecCandidate,
  type RecUnit,
  type RecView,
  type WordIndex,
  RECOMMEND_PARAMS,
  countIgnoredDays,
  finishedBeforeMark,
  groupShows,
  isRoutineProgram,
  isViewed,
  parseGenres,
  jstDay,
  normalizeSeriesName,
  playResponse,
  programWords,
  showCore,
  showKeyOf,
} from '../domain';
import type { Database } from './client';
import { playableMediaSql } from './playable-media';
import { loadWordIndex } from './recommend-words';
import {
  captures,
  channels,
  keepOwners,
  programLikes,
  programs,
  recommendationLogs,
  reservationRules,
  reservations,
  series,
  seriesRules,
  users,
  watchEvents,
  watchStates,
} from './schema';

const DAY_MS = 86_400_000;
/** 好みの材料にする放送の期間（日）。半減期30日で重みが1/8になるまで */
const HISTORY_DAYS = 90;

/**
 * 再生の記録（watch_events）とスキ（program_likes）が、記録した時点の番組からコピーしている特徴
 * （マイグレーション0065の`program_snapshot_of`）。番組の行が片づけで消えても、おすすめの学習を続けるために使う
 */
export interface ProgramSnapshot {
  /** シリーズのid。シリーズを持たない番組はnull */
  seriesId: number | null;
  /** 局のid */
  channelId: number;
  /** 番組の名前 */
  name: string;
  /** 番組の長さ（ミリ秒） */
  durationMs: number;
  /** 拡張形式の番組情報（出演者など） */
  extended: unknown;
}

function parseSnapshot(raw: unknown): ProgramSnapshot | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.channelId !== 'number' ||
    typeof r.name !== 'string' ||
    typeof r.durationMs !== 'number'
  ) {
    return null;
  }
  return {
    seriesId: typeof r.seriesId === 'number' ? r.seriesId : null,
    channelId: r.channelId,
    name: r.name,
    durationMs: r.durationMs,
    extended: r.extended ?? null,
  };
}

/** 番組の行を左結合で読んだ列（行がなければliveIdがnull） */
interface LiveFeatures {
  liveId: number | null;
  seriesId: number | null;
  channelId: number | null;
  name: string | null;
  durationMs: number | null;
  extended: unknown;
}

/**
 * 番組の行があればその値、消えていればコピーした特徴を返す。
 *
 * @param live 番組の行を左結合で読んだ列
 * @param snapshot 記録のときにコピーした特徴（JSON）
 * @returns 特徴。どちらもなければnull
 */
function featuresOf(live: LiveFeatures, snapshot: unknown): ProgramSnapshot | null {
  if (live.liveId !== null && live.channelId !== null && live.name !== null) {
    return {
      seriesId: live.seriesId,
      channelId: live.channelId,
      name: live.name,
      durationMs: live.durationMs ?? 0,
      extended: live.extended,
    };
  }
  return parseSnapshot(snapshot);
}

/** 番組の行を左結合で読むときの列 */
const liveColumns = {
  liveId: programs.id,
  seriesId: programs.seriesId,
  channelId: programs.channelId,
  name: programs.name,
  durationMs: programs.durationMs,
  extended: programs.extended,
};

/**
 * シリーズの正規化名を読む。番組の行が消えたときに、コピーしたシリーズのidから引く。
 *
 * @param db 問い合わせ先のDB
 * @param ids シリーズのid
 * @returns シリーズのidごとの正規化名
 */
async function loadNormNames(
  db: Database,
  ids: readonly number[],
): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 500) {
    const rows = await db
      .select({ id: series.id, normName: series.normName })
      .from(series)
      .where(inArray(series.id, unique.slice(i, i + 500)));
    for (const row of rows) out.set(row.id, row.normName);
  }
  return out;
}

/**
 * 番組の行（なければコピーした特徴）から、シリーズ・局・正規化名・題名・長さをそろえる。どちらもない行は外す。
 *
 * @param db 問い合わせ先のDB
 * @param rows 番組の行を左結合で読んだ行
 * @returns 特徴をそろえた行
 */
async function withFeatures<
  R extends LiveFeatures & { id: number; normName: string | null; snapshot: unknown },
>(
  db: Database,
  rows: readonly R[],
): Promise<
  {
    row: R;
    id: number;
    seriesId: number | null;
    channelId: number;
    normName: string | null;
    name: string;
    durationMs: number;
  }[]
> {
  const resolved = rows.map((row) => ({ row, f: featuresOf(row, row.snapshot) }));
  const missing = resolved.flatMap(({ row, f }) =>
    row.liveId === null && f?.seriesId != null ? [f.seriesId] : [],
  );
  const normNames = await loadNormNames(db, missing);
  return resolved.flatMap(({ row, f }) =>
    f === null
      ? []
      : [
          {
            row,
            id: row.id,
            seriesId: f.seriesId,
            channelId: f.channelId,
            name: f.name,
            durationMs: f.durationMs,
            normName:
              row.liveId === null && f.seriesId !== null
                ? (normNames.get(f.seriesId) ?? null)
                : row.normName,
          },
        ],
  );
}

const unitKeyOf = (seriesId: number | null, programId: number): string =>
  seriesId === null ? `program:${programId}` : `series:${seriesId}`;

/**
 * 正規化名を返す。`series.norm_name`、なければ番組名から作る。
 *
 * @param normName シリーズの正規化名
 * @param name 番組の名前
 * @returns 正規化名
 */
const normNameOf = (normName: string | null, name: string): string =>
  normName ?? normalizeSeriesName(name);
/**
 * 局と正規化名のキーを返す。
 *
 * @param channelId 局のid
 * @param normName シリーズの正規化名
 * @param name 番組の名前
 * @returns キー。作れないときはnull
 */
const showKeyOfRow = (channelId: number, normName: string | null, name: string): string | null =>
  showKeyOf(channelId, normNameOf(normName, name));

/**
 * 局と正規化名のキーを返す。なければ単位のキー。「おすすめに出たのに開かれなかった日数」をまとめる単位になる。
 *
 * @param r 番組の特徴
 * @returns キー
 */
const ignoredKeyOf = (r: {
  id: number;
  seriesId: number | null;
  channelId: number;
  normName: string | null;
  name: string;
}): string => showKeyOf(r.channelId, normNameOf(r.normName, r.name)) ?? unitKeyOf(r.seriesId, r.id);

/**
 * 単位の回数を数えるSQL。放送の済んだ回で、シリーズのない番組は1。単発の扱いと手応えの上限に使う。
 *
 * @param atIso 数える時点（ISO形式）
 * @returns select句に入れるSQLの断片
 */
const episodesSql = (atIso: string) => sql<number>`case when ${programs.seriesId} is null then 1
  else (select count(*)::int from programs e where e.series_id = ${programs.seriesId}
    and e.start_at <= ${atIso}::timestamptz and e.shared_with_program_id is null) end`;

/**
 * シリーズを初めて見てから、この日数を過ぎていれば、番組表に残っていない過去の回が少なくとも1回あったと見なす。
 * 番組表は先の8日ほどまでで、全録していない局の過去の番組の行は放送日が過ぎると消す（docs/design/retention.md）ので、
 * 毎週の番組が1回に見え、特別番組になってしまう。
 * shortcut: 評価で過去の時点を戻すときも、あとから分かった回を数える。月1回の番組は、初めて見てから10日までは単発に見える
 */
const SERIES_PAST_EPISODE_DAYS = 10;
const seriesHasPastEpisodeSql = sql<boolean>`coalesce((select s.created_at < now() - make_interval(days => ${SERIES_PAST_EPISODE_DAYS})
  from series s where s.id = ${programs.seriesId}), false)`;

const unitKeySql = sql<string>`coalesce('series:' || ${programs.seriesId}::text, 'program:' || ${programs.id}::text)`;

/** 好みの手応え1件 */
export interface LoadedResponse {
  /** 単位のキー（`series:<シリーズのid>`、シリーズのない番組は`program:<番組のid>`） */
  unitKey: string;
  /** 手応えのもとの番組（毎回の規則による手応えはなし） */
  programId?: number;
  /** 手応えの時刻 */
  at: Date;
  /** 手応えの強さ（0より大きい。1が最大） */
  value: number;
  /** 再生による手応え。残す・予約・キャプチャ・スキ・毎回の規則はfalse */
  play: boolean;
  /** スキによる手応え */
  liked?: boolean;
}

/** 好みの元の番組（スキした、視聴した）。番組の行が消えていれば、コピーした特徴が残る */
export interface LoadedView {
  /** 番組のid */
  programId: number;
  /** スキを付けた日時、または視聴した日時（最後） */
  at: Date;
  /** スキを付けたか */
  liked: boolean;
  /** しっかり視聴したか */
  watched: boolean;
  /** 番組の特徴 */
  features: ProgramSnapshot;
}

/** {@link loadResponses}の結果 */
export interface LoadedResponses {
  /** 好みの手応え */
  responses: LoadedResponse[];
  /** スキした番組と、しっかり視聴した番組（`isViewed`。「視聴済みにする」は含まない） */
  views: LoadedView[];
  /** 続きからのある・見終わった・「視聴済みにする」の番組（候補から外す） */
  watchedProgramIds: Set<number>;
}

/**
 * 好みの記録を読む。番組ごとに最大の手応えを1つにして、単位に集める。untilより後は見ない。
 *
 * @see docs/design/recommendations.md §3.1
 * @param db 問い合わせ先のDB
 * @param userId ユーザーのid
 * @param until この時刻までの記録を読む
 * @returns 手応え、好みの元の番組、候補から外す番組
 */
export async function loadResponses(
  db: Database,
  userId: number,
  until: Date,
): Promise<LoadedResponses> {
  const best = new Map<number, LoadedResponse>();
  const watched = new Set<number>();
  const offer = (
    programId: number,
    seriesId: number | null,
    r: Omit<LoadedResponse, 'unitKey'>,
  ) => {
    if (r.value <= 0) return;
    const cur = best.get(programId);
    if (cur === undefined || r.value > cur.value) {
      best.set(programId, { ...r, programId, unitKey: unitKeyOf(seriesId, programId) });
    }
  };

  const views = new Map<number, LoadedView>();
  const addView = (
    programId: number,
    features: ProgramSnapshot,
    at: Date,
    kind: 'liked' | 'watched',
  ) => {
    const cur = views.get(programId);
    views.set(programId, {
      programId,
      features,
      at: cur === undefined || at.getTime() > cur.at.getTime() ? at : cur.at,
      liked: kind === 'liked' || cur?.liked === true,
      watched: kind === 'watched' || cur?.watched === true,
    });
  };
  const events = await db
    .select({
      programId: watchEvents.programId,
      ...liveColumns,
      snapshot: watchEvents.programSnapshot,
      ending: watchEvents.ending,
      watchedMs: watchEvents.watchedMs,
      lastPositionMs: watchEvents.lastPositionMs,
      startedAt: watchEvents.startedAt,
    })
    .from(watchEvents)
    .leftJoin(programs, eq(programs.id, watchEvents.programId))
    .where(and(eq(watchEvents.userId, userId), lte(watchEvents.startedAt, until)));
  // 番組ごとの最後の「視聴済みにする」の時刻と、それより前の再生の視聴の合計（何回かに分けて視聴した番組がある）。
  // それより前の再生は、本編を最後まで視聴したかを見る
  const lastMarked = new Map<number, number>();
  for (const e of events) {
    if (e.ending !== 'marked_watched') continue;
    lastMarked.set(e.programId, Math.max(lastMarked.get(e.programId) ?? 0, e.startedAt.getTime()));
  }
  const watchedBeforeMark = new Map<number, number>();
  for (const e of events) {
    if (e.ending === 'marked_watched') continue;
    if ((lastMarked.get(e.programId) ?? 0) < e.startedAt.getTime()) continue;
    watchedBeforeMark.set(e.programId, (watchedBeforeMark.get(e.programId) ?? 0) + e.watchedMs);
  }
  const withEvents = new Set<number>();
  for (const e of events) {
    watched.add(e.programId);
    withEvents.add(e.programId);
    const f = featuresOf(e, e.snapshot);
    if (f === null) continue;
    if (
      e.ending !== 'marked_watched' &&
      isViewed(e.watchedMs, f.durationMs, e.ending === 'completed')
    ) {
      addView(e.programId, f, e.startedAt, 'watched');
    }
    // 「視聴済みにする」だけの再生は好みに数えない（候補から外すのみ）。再生のあとに押したときは、
    // 本編を最後まで視聴していれば最後まで再生したのと同じにする（終わりの番宣・CMを飛ばした）
    const markedAfter = (lastMarked.get(e.programId) ?? 0) >= e.startedAt.getTime();
    const value =
      e.ending === 'completed' ||
      (e.ending === 'partial' &&
        markedAfter &&
        finishedBeforeMark(e.lastPositionMs, watchedBeforeMark.get(e.programId) ?? 0, f.durationMs))
        ? 1
        : e.ending === 'partial'
          ? playResponse(e.watchedMs, f.durationMs)
          : 0;
    offer(e.programId, f.seriesId, { at: e.startedAt, value, play: true });
  }

  // 再生の記録より前の続きの位置：記録のない番組のみ。見終わったは、再生の最後までか
  // 「視聴済みにする」かを分けられないので最後まで見たとして数える（docs/design/recommendations.md §2.1）
  const states = await db
    .select({
      programId: watchStates.programId,
      ...liveColumns,
      positionMs: watchStates.positionMs,
      finished: watchStates.finished,
      createdAt: watchStates.createdAt,
      updatedAt: watchStates.updatedAt,
    })
    .from(watchStates)
    .innerJoin(programs, eq(programs.id, watchStates.programId))
    .where(and(eq(watchStates.userId, userId), lte(watchStates.createdAt, until)));
  for (const s of states) {
    watched.add(s.programId);
    if (withEvents.has(s.programId)) continue;
    if (s.finished || isViewed(s.positionMs, s.durationMs, false)) {
      addView(
        s.programId,
        {
          seriesId: s.seriesId,
          channelId: s.channelId,
          name: s.name,
          durationMs: s.durationMs,
          extended: s.extended,
        },
        s.updatedAt,
        'watched',
      );
    }
    const value = s.finished ? 1 : playResponse(s.positionMs, s.durationMs);
    offer(s.programId, s.seriesId, { at: s.updatedAt, value, play: true });
  }

  const marks = [
    ...(await db
      .select({
        programId: keepOwners.programId,
        seriesId: programs.seriesId,
        at: keepOwners.createdAt,
      })
      .from(keepOwners)
      .innerJoin(programs, eq(programs.id, keepOwners.programId))
      .where(and(eq(keepOwners.userId, userId), lte(keepOwners.createdAt, until)))),
    // キーワードの毎回予約から自動で作られた予約は、手で選んだものではないので数えない（シリーズの規則は規則のほうで数える）
    ...(await db
      .select({
        programId: reservations.programId,
        seriesId: programs.seriesId,
        at: reservations.createdAt,
      })
      .from(reservations)
      .innerJoin(programs, eq(programs.id, reservations.programId))
      .leftJoin(reservationRules, eq(reservationRules.id, reservations.ruleId))
      .where(
        and(
          // 予約はこのMiruneで共通。手応えにするのは、この人が作った予約のみ（docs/design/users.md §10）
          eq(reservations.createdBy, userId),
          lte(reservations.createdAt, until),
          notInArray(reservations.status, ['cancelled', 'expired', 'failed']),
          or(isNull(reservations.ruleId), ne(reservationRules.kind, 'keyword')),
        ),
      )),
    ...(await db
      .select({ programId: programs.id, seriesId: programs.seriesId, at: captures.createdAt })
      .from(captures)
      .innerJoin(programs, eq(programs.id, captures.programId))
      .where(and(eq(captures.userId, userId), lte(captures.createdAt, until)))),
  ];
  for (const m of marks) offer(m.programId, m.seriesId, { at: m.at, value: 1, play: false });

  // スキ：いちばん確かな「よく見た」の手応え。値は単位の上限で、古さで薄めない（時刻はuntil）。その時点で付いていたもののみ
  const likes = await db
    .select({
      programId: programLikes.programId,
      ...liveColumns,
      snapshot: programLikes.programSnapshot,
      createdAt: programLikes.createdAt,
    })
    .from(programLikes)
    .leftJoin(programs, eq(programs.id, programLikes.programId))
    .where(
      and(
        eq(programLikes.userId, userId),
        lte(programLikes.createdAt, until),
        or(isNull(programLikes.removedAt), gt(programLikes.removedAt, until)),
      ),
    );
  for (const l of likes) {
    const f = featuresOf(l, l.snapshot);
    if (f === null) continue;
    addView(l.programId, f, l.createdAt, 'liked');
    offer(l.programId, f.seriesId, {
      at: until,
      value: RECOMMEND_PARAMS.unitCap,
      play: false,
      liked: true,
    });
  }

  const responses = [...best.values()];
  // 有効な「毎回残す」「毎回予約」は、そのシリーズを最大の手応えにする。今も続いている手応えなので、時刻は規則を作った日ではなく今
  const ruleCap = RECOMMEND_PARAMS.unitCap;
  const rules = [
    ...(await db
      .select({ seriesId: seriesRules.seriesId })
      .from(seriesRules)
      .where(
        and(
          eq(seriesRules.userId, userId),
          eq(seriesRules.alwaysKeep, true),
          lte(seriesRules.createdAt, until),
        ),
      )),
    ...(await db
      .select({ seriesId: reservationRules.seriesId })
      .from(reservationRules)
      .where(
        and(
          eq(reservationRules.kind, 'series'),
          eq(reservationRules.createdBy, userId),
          eq(reservationRules.enabled, true),
          isNotNull(reservationRules.seriesId),
          lte(reservationRules.createdAt, until),
        ),
      )),
  ];
  for (const r of rules) {
    if (r.seriesId !== null) {
      responses.push({ unitKey: `series:${r.seriesId}`, at: until, value: ruleCap, play: false });
    }
  }
  return { responses, views: [...views.values()], watchedProgramIds: watched };
}

/** 点を付ける材料 */
export interface RecommendMaterial {
  /** 好みの単位 */
  units: RecUnit[];
  /** おすすめの候補 */
  candidates: RecCandidate[];
  /** スキした番組と視聴した番組（キーワードと「よく視聴するシリーズ」の元） */
  views: RecView[];
  /** 番組表の文書頻度 */
  index: WordIndex;
  /** 毎日のニュースと通販の番組を表示しない（個人設定。候補からは外してある） */
  hideRoutine: boolean;
  /** 番組の番号から、同じ番組のまとめのキー（評価の正解をキーにするのに使う） */
  groupOf: ReadonlyMap<number, string>;
}

/** グループ化・言葉の取り出し・毎日のニュースの判定に使う番組の行 */
interface ShowRow {
  id: number;
  seriesId: number | null;
  channelId: number;
  startAt: Date;
  durationMs: number;
  name: string;
  description: string | null;
  genres: unknown;
  extended: unknown;
  normName: string | null;
}

const showColumns = {
  id: programs.id,
  seriesId: programs.seriesId,
  channelId: programs.channelId,
  startAt: programs.startAt,
  durationMs: programs.durationMs,
  name: programs.name,
  description: programs.description,
  genres: programs.genres,
  extended: programs.extended,
  normName: series.normName,
};

/**
 * 番組の行を読む。
 *
 * @param db 問い合わせ先のDB
 * @param ids 番組のid
 * @returns 番組の行
 */
async function loadShowRows(db: Database, ids: readonly number[]): Promise<ShowRow[]> {
  const out: ShowRow[] = [];
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 500) {
    out.push(
      ...(await db
        .select(showColumns)
        .from(programs)
        .leftJoin(series, eq(series.id, programs.seriesId))
        .where(inArray(programs.id, unique.slice(i, i + 500)))),
    );
  }
  return out;
}

/**
 * 点を付ける材料（好みの単位、候補、好みの元の番組）を集める。同じ番組のまとめは、集めたあとにここで作る。
 *
 * @param db 問い合わせ先のDB
 * @param options ユーザーのid、材料を集める時点`at`、`live`（今再生できる番組を見るか）、番組表の文書頻度（省略時は読む）
 * @returns 材料
 */
export async function loadRecommendMaterial(
  db: Database,
  options: { userId: number; at: Date; live: boolean; index?: WordIndex },
): Promise<RecommendMaterial> {
  const { userId, at, live } = options;
  const atIso = at.toISOString();
  const since = new Date(at.getTime() - HISTORY_DAYS * DAY_MS);
  const [user] = await db
    .select({ hideRoutine: users.hideRoutinePrograms })
    .from(users)
    .where(eq(users.id, userId));
  const hideRoutine = user?.hideRoutine ?? true;
  const index = options.index ?? (await loadWordIndex(db));

  // 録画があった番組（過去の番組の行は消えない）を単位ごとに、最も新しい回の1行にする
  const offered = await db
    .selectDistinctOn([unitKeySql], {
      id: programs.id,
      seriesId: programs.seriesId,
      channelId: programs.channelId,
      startAt: programs.startAt,
      name: programs.name,
      normName: series.normName,
      genres: programs.genres,
      episodes: episodesSql(atIso),
    })
    .from(programs)
    .leftJoin(series, eq(series.id, programs.seriesId))
    .where(
      and(
        // スキした番組は、記録の窓（HISTORY_DAYS）の外でも単位にする
        or(
          gte(programs.startAt, since),
          sql`exists (select 1 from program_likes pl where pl.program_id = ${programs.id}
            and pl.user_id = ${userId} and pl.created_at <= ${atIso}::timestamptz
            and (pl.removed_at is null or pl.removed_at > ${atIso}::timestamptz))`,
        ),
        lte(programs.startAt, at),
        isNull(programs.sharedWithProgramId),
        sql`exists (select 1 from program_media m where m.program_id = ${programs.id}
          and m.created_at <= ${atIso}::timestamptz)`,
      ),
    )
    .orderBy(unitKeySql, desc(programs.startAt));

  const { responses, views: loadedViews, watchedProgramIds } = await loadResponses(db, userId, at);
  const byUnit = new Map<RecUnit['key'], RecUnit['responses'][number][]>();
  for (const r of responses) {
    byUnit.set(r.unitKey, [
      ...(byUnit.get(r.unitKey) ?? []),
      {
        at: r.at,
        value: r.value,
        ...(r.programId === undefined ? {} : { programId: r.programId }),
        ...(r.liked === true ? { liked: true } : {}),
      },
    ]);
  }

  const playable = live
    ? sql`exists (select 1 from program_media m where m.program_id = ${programs.id} and ${playableMediaSql('m')})`
    : sql`exists (select 1 from program_media m where m.program_id = ${programs.id}
        and m.created_at <= ${atIso}::timestamptz
        and (m.deleted_at is null or m.deleted_at > ${atIso}::timestamptz)
        and not (m.status = 'overwritten' and m.updated_at <= ${atIso}::timestamptz))`;
  // 予約で録った実体が、その時点で残っていたか（上書き・削除のあとなら数えない）
  const reservedAt = live
    ? sql`m.deleted_at is null`
    : sql`m.created_at <= ${atIso}::timestamptz
        and (m.deleted_at is null or m.deleted_at > ${atIso}::timestamptz)
        and not (m.status = 'overwritten' and m.updated_at <= ${atIso}::timestamptz)`;
  const rows = await db
    .select({
      ...showColumns,
      channelName: channels.name,
      pastEpisode: seriesHasPastEpisodeSql,
      // 自分の印のみ（docs/design/users.md §10）：残すは自分の持ち主の行（共通のNULLは数えない）、予約は自分が作った予約の録画。
      // キーワードの毎回予約の録画は、手で選んでいないので数えない（手応えの側のloadResponsesと同じ）
      kept: sql<boolean>`exists (select 1 from keep_owners ko where ko.program_id = ${programs.id}
        and ko.user_id = ${userId} and ko.created_at <= ${atIso}::timestamptz)`,
      reserved: sql<boolean>`exists (select 1 from program_media m
        join recordings rec on rec.id = m.recording_id
        join reservations r on r.id = rec.reservation_id
        left join reservation_rules rr on rr.id = r.rule_id
        where m.program_id = ${programs.id} and r.created_by = ${userId}
          and (rr.id is null or rr.kind <> 'keyword') and ${reservedAt})`,
    })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(series, eq(series.id, programs.seriesId))
    .where(and(lte(programs.startAt, at), isNull(programs.sharedWithProgramId), playable));

  // 好みの元と視聴した番組の行（候補にない番組も）。同じ番組のまとめと、続きの回の判定に使う
  const known = new Set(rows.map((r) => r.id));
  const extraIds = [...new Set([...loadedViews.map((v) => v.programId), ...watchedProgramIds])];
  const extraRows = await loadShowRows(
    db,
    extraIds.filter((id) => !known.has(id)),
  );
  const rowById = new Map<number, ShowRow>([...extraRows, ...rows].map((r) => [r.id, r]));

  // 同じ番組のまとめ（候補、単位の最新の回、好みの元、視聴した番組。行が消えた好みの元はコピーした特徴から）
  const shows = new Map<number, Parameters<typeof groupShows>[0][number]>();
  const addShow = (r: {
    id: number;
    channelId: number;
    seriesId: number | null;
    normName: string | null;
    name: string;
  }) => {
    shows.set(r.id, {
      id: r.id,
      channelId: r.channelId,
      seriesId: r.seriesId,
      showKey: showKeyOfRow(r.channelId, r.normName, r.name),
      name: r.name,
    });
  };
  for (const r of [...offered, ...rowById.values()]) addShow(r);
  for (const v of loadedViews) {
    if (!shows.has(v.programId)) {
      addShow({ id: v.programId, normName: null, ...v.features });
    }
  }
  const groupOf = groupShows([...shows.values()]);
  const groupSize = new Map<string, number>();
  for (const g of groupOf.values()) groupSize.set(g, (groupSize.get(g) ?? 0) + 1);

  const units: RecUnit[] = offered.map((o) => {
    const key = unitKeyOf(o.seriesId, o.id);
    return {
      key,
      groupKey: groupOf.get(o.id) ?? `g:${o.id}`,
      offeredAt: o.startAt,
      episodes: o.episodes,
      channelId: o.channelId,
      startAt: o.startAt,
      genres: parseGenres(o.genres),
      responses: byUnit.get(key) ?? [],
    };
  });

  const views: RecView[] = loadedViews.map((v) => {
    const row = rowById.get(v.programId);
    const name = row?.name ?? v.features.name;
    return {
      programId: v.programId,
      groupKey: groupOf.get(v.programId) ?? `g:${v.programId}`,
      seriesId: row?.seriesId ?? v.features.seriesId,
      channelId: row?.channelId ?? v.features.channelId,
      lv1: parseGenres(row?.genres)[0]?.lv1 ?? -1,
      name: showCore(name),
      at: v.at,
      liked: v.liked,
      watched: v.watched,
      routine: isRoutineProgram({
        genres: parseGenres(row?.genres),
        name,
        durationMs: row?.durationMs ?? v.features.durationMs,
      }),
      words: programWords({
        name,
        description: row?.description,
        extended: row === undefined ? v.features.extended : row.extended,
      }),
    };
  });

  // 同じ番組のまとめごとに、最後に視聴した回の放送の開始（これより新しい回から選ぶ）
  const watchedThrough = new Map<string, Date>();
  for (const id of watchedProgramIds) {
    const row = rowById.get(id);
    const group = groupOf.get(id);
    if (row === undefined || group === undefined) continue;
    const cur = watchedThrough.get(group);
    if (cur === undefined || row.startAt.getTime() > cur.getTime()) {
      watchedThrough.set(group, row.startAt);
    }
  }

  // おすすめに出たのに開かれなかった日数。回ごとでなく、局と正規化名ごとに数える（domain/countIgnoredDays）
  const keyColumns = {
    id: programs.id,
    seriesId: programs.seriesId,
    channelId: programs.channelId,
    normName: series.normName,
    name: programs.name,
  };
  const shown = await db
    .select({ ...keyColumns, day: recommendationLogs.day })
    .from(recommendationLogs)
    .innerJoin(programs, eq(programs.id, recommendationLogs.programId))
    .leftJoin(series, eq(series.id, programs.seriesId))
    .where(
      and(
        eq(recommendationLogs.userId, userId),
        eq(recommendationLogs.section, 'pick'),
        lte(recommendationLogs.day, jstDay(at)),
      ),
    );
  const openedRows = await db
    .select({
      id: watchEvents.programId,
      ...liveColumns,
      normName: series.normName,
      snapshot: watchEvents.programSnapshot,
      startedAt: watchEvents.startedAt,
    })
    .from(watchEvents)
    .leftJoin(programs, eq(programs.id, watchEvents.programId))
    .leftJoin(series, eq(series.id, programs.seriesId))
    .where(
      and(
        eq(watchEvents.userId, userId),
        eq(watchEvents.entry, 'recommend'),
        lte(watchEvents.startedAt, at),
      ),
    );
  const opened = await withFeatures(db, openedRows);
  const shownDays = countIgnoredDays(
    shown.map((s) => ({ key: ignoredKeyOf(s), day: s.day })),
    opened.map((o) => ({ key: ignoredKeyOf(o), day: jstDay(o.row.startedAt) })),
  );
  const candidates: RecCandidate[] = rows.flatMap((r) => {
    const genres = parseGenres(r.genres);
    if (hideRoutine && isRoutineProgram({ genres, name: r.name, durationMs: r.durationMs })) {
      return [];
    }
    const groupKey = groupOf.get(r.id) ?? `g:${r.id}`;
    const watchedThroughAt = watchedThrough.get(groupKey);
    return [
      {
        programId: r.id,
        unitKey: unitKeyOf(r.seriesId, r.id),
        groupKey,
        hasSeries: r.seriesId !== null,
        episodes:
          (index.showSize.get(r.id) ?? groupSize.get(groupKey) ?? 1) + (r.pastEpisode ? 1 : 0),
        ...(watchedThroughAt === undefined ? {} : { watchedThrough: watchedThroughAt }),
        normName: normNameOf(r.normName, r.name),
        name: r.name,
        channelId: r.channelId,
        channelName: r.channelName,
        startAt: r.startAt,
        durationMs: r.durationMs,
        genres,
        words: programWords(r),
        watched: watchedProgramIds.has(r.id),
        kept: r.kept,
        reserved: r.reserved,
        ignoredDays: shownDays.get(ignoredKeyOf(r)) ?? 0,
      },
    ];
  });
  return { units, candidates, views, index, hideRoutine, groupOf };
}

/** オフライン評価の正解になる、初めて見た再生 */
export interface FirstPlay {
  /** 番組のid */
  programId: number;
  /** 正解のキー（局と正規化名、なければ単位のキー。domainのevalKeyOfと同じ） */
  key: string;
  /** 再生を始めた時刻 */
  startedAt: Date;
}

/**
 * (from, to]の間に、おすすめ以外の入口から初めて見た再生を1件ずつ（オフライン評価の正解）。番組（局と正規化名）ごとの最初の再生を
 * `watch_events`の`started_at`で決める（番組ごとの最大の手応えの時刻ではない）。「視聴済みにする」と、見た量が手応えにならない再生は数えない。
 *
 * @param db 問い合わせ先のDB
 * @param userId ユーザーのid
 * @param from 期間の始まり（含まない）
 * @param to 期間の終わり（含む）
 * @returns 初めて見た再生
 */
export async function loadFirstPlays(
  db: Database,
  userId: number,
  from: Date,
  to: Date,
): Promise<FirstPlay[]> {
  const rows = await db
    .select({
      id: watchEvents.programId,
      ...liveColumns,
      normName: series.normName,
      snapshot: watchEvents.programSnapshot,
      entry: watchEvents.entry,
      ending: watchEvents.ending,
      watchedMs: watchEvents.watchedMs,
      startedAt: watchEvents.startedAt,
    })
    .from(watchEvents)
    .leftJoin(programs, eq(programs.id, watchEvents.programId))
    .leftJoin(series, eq(series.id, programs.seriesId))
    .where(and(eq(watchEvents.userId, userId), lte(watchEvents.startedAt, to)))
    .orderBy(watchEvents.startedAt, watchEvents.id);
  const events = await withFeatures(db, rows);
  const seen = new Set<string>();
  const out: FirstPlay[] = [];
  for (const { row: e, ...f } of events) {
    const value =
      e.ending === 'completed'
        ? 1
        : e.ending === 'partial'
          ? playResponse(e.watchedMs, f.durationMs)
          : 0;
    // 同じ番組（局と正規化名）の別のシリーズも、2回目以降として数えない
    const key = ignoredKeyOf(f);
    if (value <= 0 || seen.has(key)) continue;
    seen.add(key);
    if (e.startedAt.getTime() > from.getTime() && e.entry !== 'recommend') {
      out.push({ programId: f.id, key, startedAt: e.startedAt });
    }
  }
  return out;
}
