/**
 * 「おすすめ・よく見る番組」の画面のデータ。
 * おすすめと「よく見る」はcoordinatorの定期の処理が作った結果（recommendation_snapshots）を読み、開いたときに
 * 今も再生できるか・見終わっていないかを確かめ直す（上書きされた番組を出さない）。「キーワードに一致」は開くたびに検索する。
 * 画面を開いたとき、実際に並べた番組を`recommendation_logs`に残す（{@link recordShown}。webが書くのはこれのみ）。
 *
 * @see docs/design/recommendations.md §5.8
 * @see docs/design/recommendations.md §9.1
 * @module
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import {
  type Database,
  type RecommendationSnapshot,
  channels,
  type ShownRecommendation,
  computeRecommendations,
  listHiddenRecommendations,
  listLikedProgramIds,
  programs,
  readRecommendationSnapshot,
  recordShownRecommendations,
  series,
  seriesRules,
} from '@mirune/shared/db';
import { describeSlot } from '@mirune/shared/domain';
import { formatStart } from './format';
import { LIKED_TITLE } from './like-messages';
import { type GenreTone, toneOfLv1 } from './guide-status';
import { type ProgramListItem, loadProgramItems, playableProgram } from './programs';
import {
  GAP,
  frequentTitle,
  hiddenMeta,
  keywordNote,
  type RecommendSection,
} from './recommend-messages';
import { episodeTarget, episodeTitle } from './series-episodes';
import { parseSearchFilter, searchPrograms } from './search';
import { type UserKeyword, listKeywords } from './user-keywords';
import { type WatchProgress } from './watch-resume';

/** 「おすすめ」の段に並べる行の数 */
export const PICK_ROWS = 5;
/** 「よく見る」の各段に並べる行の数 */
export const FREQUENT_ROWS = 4;
/** 「キーワードに一致」の段に並べる行の数 */
export const KEYWORD_ROWS = 4;
/** 「スキした番組」の段に並べる行の数 */
export const LIKED_ROWS = 4;
/** 「すべてを表示」で出す本数の上限 */
export const ALL_ROWS = 30;
/** キーワード1つあたりに読む検索結果（検索の1ページぶん） */
const KEYWORD_READ = 20;

/** 「おすすめ」の段の1行 */
export interface PickRow {
  /** 番組 */
  item: ProgramListItem;
  /** おすすめの理由の文 */
  reason: string;
  /** 見せた記録（recommendation_logs）に残す点・理由の種類・探索か */
  score: number;
  /** 理由の種類 */
  reasonKind: string;
  /** 探索（普段と違う番組を混ぜたもの）か */
  explore: boolean;
}

/** 「よく視聴するシリーズ」の1行 */
export interface FrequentRow {
  /** まとめた同じ番組のシリーズ（先頭が主）。押すと回の一覧のシートを開く */
  seriesIds: number[];
  /** シリーズの名前 */
  name: string;
  /** 局と放送の枠（「かもめテレビ 木曜21:00ごろ」。間は全角の空白） */
  meta: string;
  playableCount: number;
  /** 「毎回残す」の操作の相手の番組（最も新しい再生できる回） */
  targetProgramId: number;
  /** 「毎回残す」を付けているか */
  alwaysKeep: boolean;
  /** 視聴した回の数と、最後に視聴した日時（ホームの並びに使う。古い形式の結果では0と1970年） */
  viewedCount: number;
  lastViewedAt: Date;
}

/** 「よく視聴するシリーズ」の段（大分類ごと） */
export interface FrequentSection {
  /** ジャンルの大分類 */
  major: number;
  /** 段の見出し */
  title: string;
  /** 段の色の種類 */
  tone: GenreTone;
  /** 段の行 */
  rows: FrequentRow[];
}

/** 「キーワードに一致」の段の1行 */
export interface KeywordRow {
  /** 番組 */
  item: ProgramListItem;
  /** 当たったキーワード（一覧でキーワードごとに区切る） */
  keyword: string;
  /** 「「ラーメン」字幕3回」 */
  note: string;
}

/** 「キーワードに一致」の段 */
export interface KeywordSection {
  /** 登録しているキーワードと、それに一致する再生できる番組の数 */
  keywords: (UserKeyword & { matchCount: number })[];
  /** 段の行 */
  rows: KeywordRow[];
}

/** 「おすすめに出さない」にした番組・シリーズの表示 */
export interface HiddenView {
  /** 行のID */
  id: number;
  /** 名前 */
  name: string;
  /** 局名と「シリーズ」（シリーズのない番組は局名のみ） */
  meta: string;
}

/** 「おすすめ」の画面のデータ */
export interface RecommendationsData {
  /** おすすめを計算したときの点の付け方のバージョン（見せた記録に残す）。結果がなければnull */
  paramsVersion: number | null;
  /** 「おすすめに出さない」にした番組（外した順） */
  hidden: HiddenView[];
  /** スキした番組（新しく押した順にALL_ROWS本まで。再生できなくなった番組も外せるように含める） */
  liked: ProgramListItem[];
  /** 再生できる番組が1本もない */
  noPlayable: boolean;
  /** 上の大きな1本（おすすめの1位）。なければnull */
  hero: PickRow | null;
  /** おすすめの段（2位から） */
  pick: PickRow[];
  /** 記録が少ないとき（注記を出す） */
  fewRecords: boolean;
  /** 「よく視聴するシリーズ」の段 */
  frequent: FrequentSection[];
  /** 「キーワードに一致」の段 */
  keyword: KeywordSection;
}

/**
 * まだ見ていない・今も再生できる番組だけを、点の順のまま残す
 *
 * @param items 番組
 * @returns 残した番組
 */
function stillWatchable(items: ProgramListItem[]): ProgramListItem[] {
  return items.filter((item) => episodeTarget(item) !== null && item.watch === null);
}

/**
 * 「おすすめ」の段の行を作る
 *
 * @param db DB
 * @param userId 利用者のID
 * @param snap おすすめの結果
 * @returns 行（点の順）
 */
async function pickRows(db: Database, userId: number, snap: RecommendationSnapshot) {
  const items = await loadProgramItems(
    db,
    snap.items.map((i) => i.programId),
    userId,
  );
  const byId = new Map(stillWatchable(items).map((i) => [i.id, i]));
  const rows: PickRow[] = [];
  for (const s of snap.items) {
    const item = byId.get(s.programId);
    if (item !== undefined) {
      rows.push({
        item,
        reason: s.reason,
        score: s.score,
        reasonKind: s.reasonKind,
        explore: s.explore,
      });
    }
  }
  return rows;
}

/**
 * 放送の枠（「木曜21:00ごろ」）。放送の情報のシリーズは枠を持たない
 *
 * @param row シリーズの根拠、放送する曜日、枠の分
 * @returns 枠の文。枠がなければnull
 */
function slotOf(row: {
  basis: string;
  weekdays: number | null;
  slotMinute: number | null;
}): string | null {
  return row.basis === 'title_slot' && row.weekdays !== null && row.slotMinute !== null
    ? describeSlot({ weekdays: row.weekdays, minute: row.slotMinute })
    : null;
}

/**
 * 「よく視聴するシリーズ」の段：出すシリーズの大分類ごとに、視聴した回の多い順（段の順は、段の先頭のシリーズの順）
 *
 * @param db DB
 * @param userId 利用者のID
 * @param snap おすすめの結果
 * @returns 段
 */
async function frequentSections(
  db: Database,
  userId: number,
  snap: RecommendationSnapshot,
): Promise<FrequentSection[]> {
  const ids = [...new Set(snap.frequent.series.flatMap((s) => s.seriesIds))];
  if (ids.length === 0) return [];
  const infos = await db
    .select({
      id: series.id,
      name: series.name,
      channelName: channels.name,
      basis: series.basis,
      weekdays: sql<number | null>`coalesce(${series.weekdays}, 1 << ${series.weekday})`,
      slotMinute: series.slotMinute,
      playableCount: sql<number>`(
        select count(*)::int from programs where programs.series_id = ${series.id} and ${playableProgram}
      )`,
    })
    .from(series)
    .innerJoin(channels, eq(channels.id, series.channelId))
    .where(inArray(series.id, ids));
  const byId = new Map(infos.map((i) => [i.id, i]));
  const newest = await db
    .selectDistinctOn([programs.seriesId], { seriesId: programs.seriesId, id: programs.id })
    .from(programs)
    .where(and(inArray(programs.seriesId, ids), playableProgram))
    .orderBy(programs.seriesId, desc(programs.startAt), desc(programs.id));
  const newestOf = new Map(newest.map((n) => [n.seriesId, n.id]));
  const kept = new Set(
    (
      await db
        .select({ seriesId: seriesRules.seriesId })
        .from(seriesRules)
        .where(
          and(
            eq(seriesRules.userId, userId),
            eq(seriesRules.alwaysKeep, true),
            inArray(seriesRules.seriesId, ids),
          ),
        )
    ).map((r) => r.seriesId),
  );
  const sections = new Map<number, FrequentRow[]>();
  for (const s of snap.frequent.series) {
    const main = byId.get(s.seriesIds[0] ?? -1);
    const target = s.seriesIds.map((id) => newestOf.get(id)).find((id) => id !== undefined);
    // 今見られる回が1つもないシリーズは出さない
    const playableCount = s.seriesIds.reduce((a, id) => a + (byId.get(id)?.playableCount ?? 0), 0);
    if (main === undefined || target === undefined || playableCount === 0) continue;
    const slot = slotOf(main);
    sections.set(s.major, [
      ...(sections.get(s.major) ?? []),
      {
        seriesIds: s.seriesIds,
        name: main.name,
        meta: slot === null ? main.channelName : `${main.channelName}${GAP}${slot}`,
        playableCount,
        targetProgramId: target,
        alwaysKeep: s.seriesIds.some((id) => kept.has(id)),
        viewedCount: s.count ?? 0,
        lastViewedAt: new Date(s.lastAt ?? 0),
      },
    ]);
  }
  return [...sections].map(([major, rows]) => ({
    major,
    title: frequentTitle(major),
    tone: toneOfLv1(major),
    rows: rows.slice(0, ALL_ROWS),
  }));
}

/**
 * 「キーワードに一致」の段を作る
 *
 * @param db DB
 * @param userId 利用者のID
 * @param now いまの時刻
 * @returns 段
 */
async function keywordSection(db: Database, userId: number, now: Date): Promise<KeywordSection> {
  const list = await listKeywords(db, userId);
  // キーワードごとの検索は互いに依らないので並べて行う。結果はキーワードの順に取り込む（同じ番組は先のキーワードのもの）
  const results = await Promise.all(
    list.map((k) => searchPrograms(db, parseSearchFilter({ q: k.keyword, playable: '1' }), now)),
  );
  const hits = new Map<number, { keyword: string; captions: number; startAt: Date }>();
  const keywords: KeywordSection['keywords'] = [];
  for (const [index, k] of list.entries()) {
    const result = results[index];
    if (result === undefined) continue;
    keywords.push({ ...k, matchCount: result.total });
    for (const item of result.items.slice(0, KEYWORD_READ)) {
      if (!hits.has(item.id)) {
        hits.set(item.id, {
          keyword: k.keyword,
          captions: result.scenes.get(item.id)?.count ?? 0,
          startAt: item.startAt,
        });
      }
    }
  }
  const ids = [...hits.keys()];
  const items = await loadProgramItems(db, ids, userId);
  // 見終わった番組は外す。並びは新しい順
  const rows = items
    .filter((i) => episodeTarget(i) !== null && i.watch?.finished !== true)
    .sort((a, b) => b.startAt.getTime() - a.startAt.getTime() || b.id - a.id)
    .slice(0, ALL_ROWS)
    .flatMap((item) => {
      const hit = hits.get(item.id);
      return hit === undefined
        ? []
        : [{ item, keyword: hit.keyword, note: keywordNote(hit.keyword, hit.captions) }];
    });
  return { keywords, rows };
}

/**
 * ホームの「よく視聴するシリーズ」：おすすめの画面の段（大分類ごと）を1列にして、視聴した回の多い順
 * （同じなら最後に視聴した日時の新しい順）に並べる。同じシリーズが2つの段に出ても1回だけ
 *
 * @param sections おすすめの画面の段
 * @param limit 出す行の数の上限
 * @returns 1列にした行
 */
export function flattenFrequent(
  sections: readonly FrequentSection[],
  limit: number,
): FrequentRow[] {
  const seen = new Set<string>();
  const rows: FrequentRow[] = [];
  for (const row of sections.flatMap((section) => section.rows)) {
    const key = row.seriesIds.join('-');
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  rows.sort(
    (a, b) => b.viewedCount - a.viewedCount || b.lastViewedAt.getTime() - a.lastViewedAt.getTime(),
  );
  return rows.slice(0, limit);
}

/**
 * 通常の表示のホームの「よく視聴するシリーズ」。おすすめの集計がまだなければ空（ホームでは集計しない）
 *
 * @param db DB
 * @param userId 利用者のID
 * @param limit 出す行の数の上限
 * @returns 行
 */
export async function loadFrequentSeries(
  db: Database,
  userId: number,
  limit: number,
): Promise<FrequentRow[]> {
  const snap = await readRecommendationSnapshot(db, userId);
  return snap === null ? [] : flattenFrequent(await frequentSections(db, userId, snap), limit);
}

/**
 * 「スキ」した番組
 *
 * @param db DB
 * @param userId 利用者のID
 * @returns 番組（新しく押した順）
 */
async function loadLiked(db: Database, userId: number): Promise<ProgramListItem[]> {
  const likedIds = (await listLikedProgramIds(db, userId)).slice(0, ALL_ROWS);
  const likedItems = new Map(
    (await loadProgramItems(db, likedIds, userId)).map((item) => [item.id, item]),
  );
  return likedIds.flatMap((id) => likedItems.get(id) ?? []);
}

/**
 * 「おすすめ」の画面のデータを読む。結果がまだなければここで1回作る
 *
 * @param db DB
 * @param userId 利用者のID
 * @param now いまの時刻
 * @returns 画面のデータ
 */
export async function loadRecommendations(
  db: Database,
  userId: number,
  now: Date,
): Promise<RecommendationsData> {
  const [anyPlayable] = await db
    .select({ one: sql<number>`1` })
    .from(programs)
    .where(playableProgram)
    .limit(1);
  const noPlayable = anyPlayable === undefined;
  let snap = await readRecommendationSnapshot(db, userId);
  // 定期の処理がまだ動いていない（インストール直後）ときは、ここで1回作る
  if (snap === null && !noPlayable) {
    await computeRecommendations(db, userId, now);
    snap = await readRecommendationSnapshot(db, userId);
  }
  // 区画ごとの読み込みは互いに依らないので並べて行う
  const [keyword, hiddenRows, liked, picked] = await Promise.all([
    keywordSection(db, userId, now),
    listHiddenRecommendations(db, userId),
    loadLiked(db, userId),
    snap === null
      ? null
      : Promise.all([pickRows(db, userId, snap), frequentSections(db, userId, snap)]),
  ]);
  const hidden = hiddenRows.map((h) => ({
    id: h.id,
    name: h.name,
    meta: hiddenMeta(h.channelName, h.unitKey.startsWith('series:')),
  }));
  if (snap === null || picked === null) {
    return {
      paramsVersion: null,
      hidden,
      liked,
      noPlayable,
      hero: null,
      pick: [],
      fewRecords: false,
      frequent: [],
      keyword,
    };
  }
  const [rows, frequent] = picked;
  return {
    paramsVersion: snap.paramsVersion,
    hidden,
    liked,
    noPlayable,
    hero: rows[0] ?? null,
    pick: rows.slice(1),
    fewRecords: !snap.personal,
    frequent,
    keyword,
  };
}

/**
 * 段の見出し
 *
 * @param data 画面のデータ
 * @param section 段
 * @returns 見出し。出さない段はnull
 */
export function sectionTitleOf(
  data: RecommendationsData,
  section: RecommendSection,
): string | null {
  if (section === 'pick') return 'おすすめ';
  if (section === 'keywords') return 'キーワードに一致';
  if (section === 'liked') return LIKED_TITLE;
  const major = Number(section.slice('frequent-'.length));
  return data.frequent.find((f) => f.major === major)?.title ?? null;
}

/* ---------- 「よく見る」のシリーズの回の一覧（シート） ---------- */

/** シリーズの回の一覧の1回 */
export interface SeriesSheetEpisode {
  /** 番組の番号 */
  programId: number;
  /** 再生する映像の番号 */
  mediaId: number;
  /** サムネイルがあるか */
  hasThumbnail: boolean;
  /** 回の見出し */
  title: string;
  /** 放送の開始時刻 */
  startAt: Date;
  /** 日時の表示（`11/5（木）21:00`） */
  startText: string;
  /** 視聴の記録。なければnull */
  watch: WatchProgress | null;
}

/** シリーズの回の一覧 */
export interface SeriesSheet {
  /** シリーズの名前 */
  name: string;
  /** 局と放送の枠 */
  meta: string;
  /** 「毎回残す」を付けている（付けるのは最も新しい回の番組から） */
  alwaysKeep: boolean;
  /** 「毎回残す」の操作の相手の番組（最も新しい回）。回がなければnull */
  targetProgramId: number | null;
  /** 続きから見る：見終わっていない最も古い回。すべて見終わっていればnull */
  resume: { mediaId: number; title: string } | null;
  /** 回（新しい順） */
  episodes: SeriesSheetEpisode[];
}

/**
 * シリーズ（まとめた同じ番組の複数のシリーズ）の再生できる回を新しい順に。全録のみの回も並ぶ
 *
 * @param db DB
 * @param seriesIds まとめたシリーズのID（先頭が主）
 * @param userId 利用者のID
 * @returns 回の一覧。シリーズがなければnull
 */
export async function loadSeriesSheet(
  db: Database,
  seriesIds: number[],
  userId: number,
): Promise<SeriesSheet | null> {
  if (seriesIds.length === 0) return null;
  const [info] = await db
    .select({
      name: series.name,
      channelName: channels.name,
      basis: series.basis,
      weekdays: sql<number | null>`coalesce(${series.weekdays}, 1 << ${series.weekday})`,
      slotMinute: series.slotMinute,
    })
    .from(series)
    .innerJoin(channels, eq(channels.id, series.channelId))
    .where(eq(series.id, seriesIds[0] ?? -1));
  if (info === undefined) return null;
  const rows = await db
    .select({ id: programs.id, name: programs.name, eitSeries: programs.eitSeries })
    .from(programs)
    .where(and(inArray(programs.seriesId, seriesIds), playableProgram))
    .orderBy(desc(programs.startAt), desc(programs.id))
    .limit(100);
  const items = await loadProgramItems(
    db,
    rows.map((r) => r.id),
    userId,
  );
  const byRow = new Map(rows.map((r) => [r.id, r]));
  const episodes = items.flatMap((item): SeriesSheetEpisode[] => {
    const target = episodeTarget(item);
    const row = byRow.get(item.id);
    if (target === null || row === undefined) return [];
    return [
      {
        programId: item.id,
        mediaId: target.mediaId,
        hasThumbnail: target.hasThumbnail,
        title: episodeTitle(row.name, row.eitSeries),
        startAt: item.startAt,
        startText: formatStart(item.startAt),
        watch: item.watch,
      },
    ];
  });
  // 新しい順に並べ直す（loadProgramItemsの並びに頼らない）
  episodes.sort((a, b) => b.startAt.getTime() - a.startAt.getTime() || b.programId - a.programId);
  const oldestUnfinished = [...episodes].reverse().find((e) => e.watch?.finished !== true);
  const [rule] = await db
    .select({ alwaysKeep: seriesRules.alwaysKeep })
    .from(seriesRules)
    .where(and(eq(seriesRules.userId, userId), inArray(seriesRules.seriesId, seriesIds)))
    .orderBy(asc(seriesRules.seriesId));
  const slot = slotOf(info);
  return {
    name: info.name,
    meta: slot === null ? info.channelName : `${info.channelName}${GAP}${slot}`,
    alwaysKeep: rule?.alwaysKeep === true,
    targetProgramId: episodes[0]?.programId ?? null,
    resume:
      oldestUnfinished === undefined
        ? null
        : { mediaId: oldestUnfinished.mediaId, title: oldestUnfinished.title },
    episodes,
  };
}

/**
 * 「おすすめ」の画面（`/recommendations`）を開いたとき、実際に並べた番組を残す：上の大きな1本とおすすめの段の
 * PICK_ROWS本（おすすめ）、よく見る・キーワードに一致の各段の行。「すべてを表示」の先は含めない
 *
 * @param db DB
 * @param userId 利用者のID
 * @param now いまの時刻
 * @param data 画面のデータ
 */
export async function recordShown(
  db: Database,
  userId: number,
  now: Date,
  data: RecommendationsData,
): Promise<void> {
  const picks = [...(data.hero === null ? [] : [data.hero]), ...data.pick.slice(0, PICK_ROWS)];
  const entries: ShownRecommendation[] = picks.map((row, i) => ({
    programId: row.item.id,
    section: 'pick',
    rank: i + 1,
    score: row.score,
    reasonKind: row.reasonKind,
    explore: row.explore,
    paramsVersion: data.paramsVersion,
  }));
  for (const section of data.frequent) {
    section.rows.slice(0, FREQUENT_ROWS).forEach((row, i) => {
      entries.push({
        programId: row.targetProgramId,
        section: 'frequent',
        rank: i + 1,
        score: 0,
        reasonKind: 'frequent',
        explore: false,
      });
    });
  }
  data.keyword.rows.slice(0, KEYWORD_ROWS).forEach((row, i) => {
    entries.push({
      programId: row.item.id,
      section: 'keyword',
      rank: i + 1,
      score: 0,
      reasonKind: 'keyword',
      explore: false,
    });
  });
  await recordShownRecommendations(db, userId, now, entries);
}
