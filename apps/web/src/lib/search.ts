/**
 * 番組情報のキーワード検索。
 *
 * 対象は番組名・説明・詳しい内容。録っていない番組も探す。語が空でも、局・ジャンル・日付を選んでいれば、
 * その条件で全件から絞って出す。比べるのは`programs.search_text`（NFKC・小文字。pg_trgmのGIN索引）。
 * 字幕の検索は`in=`（探す場所）で切り替える（問い合わせは`caption-search.ts`）。
 *
 * @see docs/design/caption-search.md §5
 * @module
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { type Database, channels, keeps, programs } from '@mirune/shared/db';
import { type GuideProgram, guideKeepFields, guideMediaSql, parseGuideMedia } from './guide';
import { loadKeepOwnership, ownershipOf } from './keep-owners';
import {
  type ProgramConditions,
  type SearchParams,
  conditionsToParams,
  hasConditions,
  parseConditions,
  positiveInt,
} from './program-filter';
import { decideProgramState, playActionOf } from './guide-status';
import { PAGE_SIZE, conditionClauses, playableProgram } from './programs';
import { type SearchChannel, mergeSearchChannels } from './search-channels';
import { likePattern, parseSearchTerms } from './search-query';
import {
  type ProgramScenes,
  type SearchScope,
  captionProgramIdsSql,
  loadScenes,
  parseSearchScope,
  scopeParams,
  sceneTotal,
  scopeIncludes,
  scopeSources,
} from './caption-search';

/** 並び：放送が新しい順（既定）・古い順 */
export type SearchSort = 'new' | 'old';
/** 結果の表示：サムネイルの並び（既定）・リスト */
export type SearchView = 'grid' | 'list';

/** 検索の条件（URLの問い合わせから作る） */
export interface SearchFilter extends ProgramConditions {
  /** 検索語（NFKC・小文字にそろえてある）。空でも、絞り込みの条件があれば検索する */
  terms: string[];
  /** 入力されたままの文字（入力欄に戻す）。長さは切ってある */
  raw: string;
  /** 再生できる番組のみ */
  playableOnly: boolean;
  /** 探す場所：番組情報・字幕・音声のうち選んだもの（URLに`in`がなければすべて。複数なら`in=info&in=captions`のように並べる） */
  scope: SearchScope;
  sort: SearchSort;
  view: SearchView;
  /** 結果のページの番号（1から） */
  page: number;
}

/**
 * URLの問い合わせを検索の条件にする。
 *
 * @param query - URLの問い合わせ
 * @returns 検索の条件
 */
export function parseSearchFilter(query: SearchParams): SearchFilter {
  const raw = ((Array.isArray(query.q) ? query.q[0] : query.q) ?? '').slice(0, 200);
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  return {
    ...parseConditions(query),
    terms: parseSearchTerms(raw),
    raw,
    // 既定は「再生できるもののみ」。外したときだけURLに`playable=0`がある
    playableOnly: first(query.playable) !== '0',
    scope: parseSearchScope(query.in),
    sort: first(query.sort) === 'old' ? 'old' : 'new',
    view: first(query.view) === 'list' ? 'list' : 'grid',
    page: positiveInt(query.page) ?? 1,
  };
}

/**
 * 探す条件がある：検索語があるか、チャンネル・ジャンル・日付などの絞り込みを選んでいる。
 * 「再生できるもののみ」だけでは探さない（全件を出すだけで、絞り込みにならないため）。
 *
 * @param filter - 検索の条件
 * @returns 探す条件があるときtrue
 */
export const isSearching = (filter: SearchFilter): boolean =>
  filter.terms.length > 0 || hasConditions(filter);

/**
 * 検索のURLを作る。条件を変えたときはページを1に戻す。
 *
 * @param filter - 今の検索の条件
 * @param patch - 変える項目
 * @param program - 渡すと、その番組の詳細を開いた形にする（番組の番号）
 * @returns 検索のURL
 */
export function searchHref(
  filter: SearchFilter,
  patch: Partial<SearchFilter> = {},
  program: number | null = null,
): string {
  const next: SearchFilter = { ...filter, ...patch };
  if (patch.page === undefined) next.page = 1;
  const ordered = conditionParams(next);
  if (next.view === 'list') ordered.set('view', 'list');
  if (next.page > 1) ordered.set('page', String(next.page));
  if (program !== null) ordered.set('program', String(program));
  const text = ordered.toString();
  return text === '' ? '/search' : `/search?${text}`;
}

/**
 * 検索の条件（語・絞り込み・再生できるもののみ・探す場所・並び）のURLの問い合わせを作る。既定の値は書かない。
 *
 * @param filter - 検索の条件
 * @returns URLの問い合わせ
 */
function conditionParams(filter: SearchFilter): URLSearchParams {
  const ordered = new URLSearchParams();
  if (filter.raw !== '') ordered.set('q', filter.raw);
  for (const [key, value] of conditionsToParams(filter)) ordered.set(key, value);
  if (!filter.playableOnly) ordered.set('playable', '0');
  for (const place of scopeParams(filter.scope) ?? []) ordered.append('in', place);
  if (filter.sort === 'old') ordered.set('sort', 'old');
  return ordered;
}

/**
 * よく検索する条件に持つ問い合わせ（`?`なし）。表示・ページ・開いている番組は条件でないので含めない。
 * 同じ条件は同じ文字になる（追加済みかの判定に使う）
 *
 * @param filter - 検索の条件
 * @returns 問い合わせの文字列
 */
export const savedSearchQuery = (filter: SearchFilter): string =>
  conditionParams(filter).toString();

/**
 * 検索語の条件（すべての語を含む）を作る。語がなければ条件なし（空の配列）。
 *
 * @param terms - 検索語
 * @returns SQLの条件。語ごとに1つ
 */
export function termClauses(terms: readonly string[]) {
  return terms.map((term) => sql`${programs.searchText} like ${likePattern(term)}`);
}

/** 検索の結果の番組1件 */
export interface SearchItem extends GuideProgram {
  channelName: string;
  /** サムネイルのある変換済みの実体の番号。なければnull */
  thumbnailMediaId: number | null;
  /** 詳しい内容（拡張形式）。当たった場所の抜き出しに使う。保存してある形のまま */
  extended: unknown;
}

/** 検索の結果の1ページ */
export interface SearchPage {
  items: SearchItem[];
  /** 条件に当たった番組の総数 */
  total: number;
  /** このページの番号（1から） */
  page: number;
  pageCount: number;
  /** 字幕・音声の場面（番組の番号ごと）。探さないとき（`scope`が番組情報のみ、語がない）は空 */
  scenes: Map<number, ProgramScenes>;
  /** 結果の番組すべての、字幕・音声の場面の数（件数の行に出す）。探さないときは0 */
  sceneTotal: number;
  /** 結果に音声の場面がある（件数の下に、誤りがありうる旨の1文を出す） */
  hasAudioScenes: boolean;
  /** 結果にテロップの場面がある */
  hasTelopScenes: boolean;
}

/**
 * 検索語をすべて含む番組を出す。ジャンル・局・日付（とシリーズ）で絞れる。並びは`searchOrder`
 * （再生できる番組が先）。`playableOnly`なら再生できる番組のみ。語が空でも、絞り込みを選んでいればその条件で全件から出す。
 * 語も絞り込みもないときは何も探さない。
 *
 * @param db - DBの接続
 * @param filter - 検索の条件
 * @param now - 現在の時刻。並びで放送予定かどうかを分ける
 * @param userId - 「残した」表示を決める今のユーザー。決めないときはnull
 * @returns 結果の1ページ
 */
export async function searchPrograms(
  db: Database,
  filter: SearchFilter,
  now: Date = new Date(),
  userId: number | null = null,
): Promise<SearchPage> {
  const empty: SearchPage = {
    items: [],
    total: 0,
    page: 1,
    pageCount: 1,
    scenes: new Map(),
    sceneTotal: 0,
    hasAudioScenes: false,
    hasTelopScenes: false,
  };
  if (!isSearching(filter)) return empty;
  const base = and(
    // イベント共有の番組（サブチャンネルが本チャンネルと同じ放送の時間）は、本チャンネルの番組として出すので除く
    isNull(programs.sharedWithProgramId),
    ...conditionClauses(filter, null, true, userId),
    filter.playableOnly ? playableProgram : undefined,
  );
  // 字幕・音声を探すのは、語があるときのみ。番組は、番組情報で当たるか、字幕・音声で当たるか（`in=`で絞れる）
  const sources = filter.terms.length > 0 ? scopeSources(filter.scope) : [];
  const captions = sources.length > 0;
  const withInfo = scopeIncludes(filter.scope, 'info');
  const info = termClauses(filter.terms);
  const where = !captions
    ? and(base, ...info)
    : !withInfo
      ? and(base, sql`${programs.id} in (${captionProgramIdsSql(filter.terms, base, sources)})`)
      : and(
          base,
          sql`${programs.id} in (
            select programs.id from programs where ${and(...info)}
            union select cap.program_id from (${captionProgramIdsSql(filter.terms, base, sources)}) cap
          )`,
        );

  const [totalRow] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(programs)
    .where(where);
  const total = totalRow?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, filter.page), pageCount);
  if (total === 0) return { ...empty, page, pageCount };

  const rows = await db
    .select({
      id: programs.id,
      channelId: programs.channelId,
      channelName: channels.name,
      startAt: programs.startAt,
      endAt: programs.endAt,
      name: programs.name,
      description: programs.description,
      extended: programs.extended,
      genres: programs.genres,
      hasKeep: sql<boolean>`${keeps.programId} is not null`,
      broadcastCopy: keeps.broadcastCopy,
      broadcastCopyPercent: keeps.broadcastCopyPercent,
      media: guideMediaSql,
      thumbnailMediaId: sql<number | null>`(
        select m.id from program_media m
        where m.program_id = ${programs.id} and m.kind = 'converted' and m.status = 'ready'
          and m.deleted_at is null and m.thumbnail_path is not null
        order by m.recorded_from nulls last, m.id limit 1
      )`,
    })
    .from(programs)
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(keeps, eq(keeps.programId, programs.id))
    .where(where)
    .orderBy(...searchOrder(now, filter.sort))
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE);

  const [owners, scenes, totals] = await Promise.all([
    loadKeepOwnership(
      db,
      rows.filter((row) => row.hasKeep).map((row) => row.id),
      userId,
    ),
    captions
      ? loadScenes(
          db,
          filter.terms,
          rows.map((row) => row.id),
          sources,
        )
      : new Map<number, ProgramScenes>(),
    captions
      ? sceneTotal(db, filter.terms, base, sources, withInfo ? and(...info) : undefined)
      : { total: 0, audio: 0, telop: 0 },
  ]);
  return {
    items: rows.map((row) => ({
      ...row,
      ...guideKeepFields(ownershipOf(owners, row.id), row),
      media: parseGuideMedia(row.media),
    })),
    total,
    page,
    pageCount,
    scenes,
    sceneTotal: totals.total,
    hasAudioScenes: totals.audio > 0,
    hasTelopScenes: totals.telop > 0,
  };
}

/**
 * 並び（語があるときも、条件だけのときも同じ）：
 * 1. 再生できる番組を、放送が新しい順（録画した番組を探す人が、先頭で見つけられる）
 * 2. 放送予定の番組を、放送が近い順（来週の番組ばかりが上に来ないように）
 * 3. 残り（録画していない番組、削除された番組）を、放送が新しい順
 * 放送予定かどうかの境目は`now`で決まる（始まっている＝start_at <= now）。同じ時刻は番号の降順で、ページの境目でぶれない。
 *
 * @param now - 現在の時刻
 * @param sort - 並び。`old`なら、再生できる番組と残りの時刻の向きを逆にする（放送予定は近い順のまま）
 * @returns `order by`に渡すSQLの並び
 */
export function searchOrder(now: Date, sort: SearchSort = 'new') {
  const upcoming = sql`${programs.startAt} > ${now.toISOString()}::timestamptz`;
  // 古い順は、再生できる番組と残りの時刻の向きを逆にする（放送予定は近い順のまま）
  const direction = sort === 'old' ? sql`asc` : sql`desc`;
  return [
    sql`case when ${playableProgram} then 0 when ${upcoming} then 1 else 2 end asc`,
    sql`case when ${upcoming} and not ${playableProgram} then ${programs.startAt} end asc`,
    sql`${programs.startAt} ${direction}`,
    sql`${programs.id} ${direction}`,
  ];
}

/**
 * `searchOrder`の区分を、結果の1件から求める（0＝再生できる、1＝放送予定、2＝残り）。SQLの並びと同じ決まりを
 * 画面の側の判定（`decideProgramState`）で書いたもの。テストで並びを確かめるのに使う
 *
 * @param item - 結果の1件
 * @param now - 現在の時刻
 * @returns 区分
 */
export function searchRank(item: Pick<SearchItem, 'media' | 'startAt'>, now: Date): 0 | 1 | 2 {
  const state = decideProgramState({ media: item.media, startAt: item.startAt, now });
  if (playActionOf(state).kind === 'watch') return 0;
  return item.startAt.getTime() > now.getTime() ? 1 : 2;
}

export type { SearchChannel } from './search-channels';

/**
 * 検索の局の選択肢を読む。並びは番組表と同じ。同じ名前の局（サブチャンネル）は1つにまとめる。
 *
 * @param db - DBの接続
 * @returns 局の選択肢
 */
export async function listSearchChannels(db: Database): Promise<SearchChannel[]> {
  const rows = await db
    .select({
      id: channels.id,
      name: channels.name,
      type: channels.type,
      networkId: channels.networkId,
      serviceId: channels.serviceId,
      remoteControlKeyId: channels.remoteControlKeyId,
    })
    .from(channels)
    .orderBy(sql`${channels.sortOrder} asc`, sql`${channels.id} asc`);
  return mergeSearchChannels(rows);
}
