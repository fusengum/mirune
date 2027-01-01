/**
 * 録画一覧・検索・再生画面・ダウンロードが使う、番組と録画の実体の読み出し。DBのprograms・program_media・recordings・
 * channels・series・keeps・reservationsなどを読む。
 * 「再生できる番組」は、変換済みの映像かDR（放送画質）が残っている番組。
 *
 * @see docs/design/split-recordings.md §3
 * @module
 */
import {
  type SQL,
  and,
  asc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from 'drizzle-orm';
import {
  type Database,
  channels,
  keeps,
  listLikedProgramIds,
  playableBroadcastStatusList,
  playableMediaSql,
  programMedia,
  programs,
  recordings,
  reservations,
  series,
  seriesRules,
  storages,
} from '@mirune/shared/db';
import {
  type KeepCopyState,
  type PlaybackAudioChannels,
  describeVideo,
  genreLabel,
  judgeManualDelete,
  playbackAudioChannelsOf,
  ringFilesOf,
  sourceHeightOf,
} from '@mirune/shared/domain';
import { downloadFileName } from '@mirune/shared/download';
import type { StoredProgramInfo } from './guide';
import { warnIfCopyDurationShort } from './copy-duration';
import { type WatchCmSegments, loadWatchCmSegments } from './cm-playback';
import { loadCmSkipMedia } from './cm-marks';
import { logoDisplayOrder, logoDisplayTypesSql } from './logos';
import { earliestExpiry } from './keep-expiry';
import { loadKeepOwnership, loadKeepOwnershipOf, ownershipOf } from './keep-owners';
import { type KeepOwnership, isKept } from './keep-ownership';
import {
  CONVERTING,
  PLAYABLE_BROADCAST,
  STORED_BROADCAST,
  isConverting,
  isRecordingBroadcast,
  isReservedOrigin,
  isStoredBroadcast,
} from './media-states';
import {
  type ProgramConditions,
  type ProgramFilter,
  dateRangeBounds,
  describeGenreFilter,
} from './program-filter';
import { type WatchProgress, recordOffsetMs } from './watch-resume';
import { type TimelinePartInput, type WatchTimeline, buildWatchTimeline } from './watch-timeline';
import { getWatchProgressMap } from './watch-states';
import {
  type DownloadPart,
  type MediaRow,
  isPlayableBroadcastRow,
  isPlayableConverted,
  toDownloadParts,
  toPartInput,
} from './program-timeline';

/** 変換済み（`ready`の変換版がある番組）の条件。削除済みは含めない */
const readyConverted = and(
  eq(programMedia.kind, 'converted'),
  eq(programMedia.status, 'ready'),
  isNull(programMedia.deletedAt),
  isNotNull(programMedia.path),
);

/**
 * 変換中があれば'converting'、なければ変換待ちがあれば'queued'（`decideProgramState`と同じ優先）
 *
 * @param rows 変換版の実体
 * @returns 変換中か変換待ちか。どちらもなければnull
 */
const pendingOf = (rows: { status: string }[]): ProgramListItem['pending'] =>
  rows.some((r) => isConverting(r.status))
    ? 'converting'
    : rows.some((r) => r.status === 'queued')
      ? 'queued'
      : null;

/** 録画一覧の1ページに並べる番組の数 */
export const PAGE_SIZE = 20;

/**
 * 画面に渡す、残した番組の項目。「残した」は自分か共通で残したとき。DRのコピーの状態は、自分と共通の番組のみ出す
 * （ほかの人だけが残した番組は、自分には残していない番組として見せる）
 *
 * @param owners 残した持ち主の内訳
 * @param copy DR（放送画質）のコピーの状態と進み具合
 * @returns 画面に渡す、残した番組の項目
 */
function keepFields(
  owners: KeepOwnership,
  copy: { broadcastCopy: KeepCopyState | null; broadcastCopyPercent: number | null } | undefined,
) {
  const kept = isKept(owners);
  return {
    kept,
    keptMine: owners.keptMine,
    keptCommon: owners.keptCommon,
    keptOthers: owners.keptOthers,
    broadcastCopy: kept ? (copy?.broadcastCopy ?? null) : null,
    broadcastCopyPercent: kept ? (copy?.broadcastCopyPercent ?? null) : null,
  };
}

/*
 * 録画一覧と検索の、共通の条件。
 * 残した番組と予約で録った番組は、少ない側（keep_owners、予約の録画）から番組の番号を集めて`in`で当てる
 * （全部の番組に1件ずつexistsで聞くと、再生できる番組の数だけ調べることになる）。
 */

/** 再生できる実体を持つ番組 */
export const playableProgram: SQL = sql`exists (
  select 1 from program_media m where m.program_id = ${programs.id} and ${playableMediaSql('m')}
)`;

/**
 * 残した番組（「残す」と「毎回残す」）のうち、自分と共通のものの番号を引くSQL（docs/design/users.md §6）
 *
 * @param userId 自分の利用者のID。なければ共通のみ
 * @returns 番組の番号を返すSQL
 */
const keptProgramIds = (userId: number | null): SQL =>
  userId === null
    ? sql`select o.program_id from keep_owners o where o.user_id is null`
    : sql`select o.program_id from keep_owners o where o.user_id is null or o.user_id = ${userId}`;

/**
 * 予約で録画した番組の番号を引くSQL（DRか変換版のどちらかが予約の録画。自分の予約と、作った人のいない予約）
 *
 * @param userId 自分の利用者のID。なければ作った人のいない予約のみ
 * @returns 番組の番号を返すSQL
 */
const reservedProgramIds = (userId: number | null): SQL =>
  sql`select m.program_id from program_media m join recordings rec on rec.id = m.recording_id
  left join reservations r on r.id = rec.reservation_id
  where rec.origin in ('reservation', 'edcb') and m.deleted_at is null
  and ${userId === null ? sql`r.created_by is null` : sql`(r.created_by is null or r.created_by = ${userId})`}`;

/**
 * 残した番組のうち、自分と共通のもの。
 * ほかの人だけが残した番組は、自動削除されなくても、自分の一覧には出さない
 *
 * @param userId 自分の利用者のID。なければ共通のみ
 * @returns 条件のSQL
 */
const keptProgram = (userId: number | null): SQL =>
  sql`${programs.id} in (${keptProgramIds(userId)})`;

/**
 * 予約で録画した番組（docs/design/reservation.md §3.4）。
 * 録画一覧には自分が予約した番組と、作った人のいない予約（共通）の番組を並べる（docs/design/users.md §8）。予約の画面は共通
 *
 * @param userId 自分の利用者のID。なければ作った人のいない予約のみ
 * @returns 条件のSQL
 */
const reservedProgram = (userId: number | null): SQL =>
  sql`${programs.id} in (${reservedProgramIds(userId)})`;

/**
 * 録画一覧に並べる番組：再生できる番組のうち、予約で録った番組と残した番組。
 * 全録だけの番組は外す（番組表と検索から見る）。検索には効かせない
 *
 * @param userId 自分の利用者のID。なければ共通のみ
 * @returns 条件のSQL
 */
export const recordingListProgram = (userId: number | null): SQL =>
  sql`(${programs.id} in (${keptProgramIds(userId)} union all ${reservedProgramIds(userId)}) and ${playableProgram})`;

/**
 * 絞り込みの条件（録画一覧と検索で共通）。`skip`の条件は入れない（分類の件数を数えるとき）
 *
 * @param conditions 絞り込みの条件
 * @param skip 入れない条件の分類。なければnull
 * @param sameStation 局の条件に、同じ放送網の同じ名前の局（サブチャンネル）も含める。検索の局の選択肢は、同じ名前の局を1つにまとめて出すため（`mergeSearchChannels`）
 * @param userId 残した番組を絞る「自分」。なければ共通のみ
 * @returns 条件のSQLの配列（条件のない項目はundefined）
 */
export function conditionClauses(
  conditions: ProgramConditions,
  skip: 'genre' | 'channel' | 'series' | 'date' | null = null,
  sameStation = false,
  userId: number | null = null,
): (SQL | undefined)[] {
  const bounds = dateRangeBounds(conditions.from, conditions.to);
  return [
    // 残した番組のみ（分類の件数にも効かせる。分類の方法にはならないのでskipはない）
    conditions.kept ? keptProgram(userId) : undefined,
    // 予約で録画した番組のみ
    conditions.reserved ? reservedProgram(userId) : undefined,
    skip === 'genre' || conditions.genre === null
      ? undefined
      : sql`${programs.genres} @> ${JSON.stringify([
          conditions.genre.lv2 === null
            ? { lv1: conditions.genre.lv1 }
            : { lv1: conditions.genre.lv1, lv2: conditions.genre.lv2 },
        ])}::jsonb`,
    skip === 'channel' || conditions.channelId === null
      ? undefined
      : sameStation
        ? sql`${programs.channelId} in (
            select c2.id from channels c1
            join channels c2 on c2.network_id = c1.network_id and c2.name = c1.name
            where c1.id = ${conditions.channelId}
          )`
        : eq(programs.channelId, conditions.channelId),
    skip === 'series' || conditions.seriesId === null
      ? undefined
      : eq(programs.seriesId, conditions.seriesId),
    skip === 'date' || bounds.gte === null ? undefined : gte(programs.startAt, bounds.gte),
    skip === 'date' || bounds.lt === null ? undefined : lt(programs.startAt, bounds.lt),
  ];
}

/**
 * 消える日の目安（並べ替えに使う）。残している番組は消えないのでnull（最後）。
 * 変換済みの保持期間の終わり、なければDR（放送画質）の上書き・削除の時期
 */
const expiryKey: SQL = sql`(case when exists (select 1 from keeps k where k.program_id = ${programs.id}) then null else coalesce(
  (select min(m.expires_at) from program_media m
    where m.program_id = ${programs.id} and m.kind = 'converted' and m.status = 'ready' and m.deleted_at is null),
  (select min(case when m.status in ('recording', 'available') then m.estimated_overwrite_at else m.expires_at end)
    from program_media m
    where m.program_id = ${programs.id} and m.kind = 'broadcast'
      and m.status in (${playableBroadcastStatusList}) and m.deleted_at is null)
) end)`;

/**
 * 並べ替えの句。同じ値のときは新しい番組を先にして、ページの境目で順がぶれないようにする
 *
 * @param sort 並べ替えの種類
 * @returns 並べ替えのSQLの配列
 */
function orderClauses(sort: ProgramFilter['sort']): SQL[] {
  switch (sort) {
    case 'new':
      return [sql`${programs.startAt} desc`, sql`${programs.id} desc`];
    case 'old':
      return [sql`${programs.startAt} asc`, sql`${programs.id} asc`];
    case 'expiry':
      return [
        sql`${expiryKey} asc nulls last`,
        sql`${programs.startAt} desc`,
        sql`${programs.id} desc`,
      ];
  }
}

/* ---------- 分類（左の一覧）の件数 ---------- */

/** 左の分類の1項目 */
export interface FacetItem {
  /** URLに入れる値（ジャンルは`7`、中分類は`7.0`、局とシリーズは番号、日は`YYYY-MM-DD`） */
  key: string;
  /** 画面に出す名前 */
  label: string;
  /** 番組の数 */
  count: number;
}

/** 左の分類の一覧と件数 */
export interface ProgramFacets {
  /** 分類の条件を外したときの番組数（「すべて」の件数） */
  total: number;
  /** 分類の項目 */
  items: FacetItem[];
  /** ジャンルで大分類を選んでいるときの、中分類 */
  minors: FacetItem[];
}

type Rows<T> = T[];

async function rowsOf<T>(db: Database, query: SQL): Promise<Rows<T>> {
  return (await db.execute(query)) as unknown as Rows<T>;
}

const FACET_SERIES_LIMIT = 30;
const FACET_DAYS_LIMIT = 31;

/**
 * 左の分類の一覧（現在の分類の方法のぶんだけ）と件数。ほかの絞り込みは効かせたまま、その分類の条件だけを外して数える
 * （選んでいるジャンルの隣のジャンルの件数が分かる）。再生できる番組だけを数える。
 *
 * @param db DB
 * @param filter 絞り込みと並べ方・ページ
 * @param userId 自分の利用者のID。なければ共通のみ
 * @returns 分類の一覧と件数
 */
export async function programFacets(
  db: Database,
  filter: ProgramFilter,
  userId: number | null = null,
): Promise<ProgramFacets> {
  const where = (skip: 'genre' | 'channel' | 'series' | 'date') =>
    and(recordingListProgram(userId), ...conditionClauses(filter, skip, false, userId)) ??
    sql`true`;

  const totalOf = async (skip: 'genre' | 'channel' | 'series' | 'date'): Promise<number> => {
    const [row] = await rowsOf<{ n: number }>(
      db,
      sql`select count(*)::int as n from programs where ${where(skip)}`,
    );
    return row?.n ?? 0;
  };

  switch (filter.axis) {
    case 'genre': {
      const rows = await rowsOf<{ lv1: number; n: number }>(
        db,
        sql`select (g.value->>'lv1')::int as lv1, count(distinct programs.id)::int as n
          from programs cross join lateral jsonb_array_elements(programs.genres) as g(value)
          where ${where('genre')}
          group by 1 order by 1`,
      );
      const items = rows.flatMap((row) => {
        const label = genreLabel({ lv1: row.lv1, lv2: 15 });
        return label === null ? [] : [{ key: String(row.lv1), label: label.major, count: row.n }];
      });
      let minors: FacetItem[] = [];
      if (filter.genre !== null) {
        const lv1 = filter.genre.lv1;
        const minorRows = await rowsOf<{ lv2: number; n: number }>(
          db,
          sql`select (g.value->>'lv2')::int as lv2, count(distinct programs.id)::int as n
            from programs cross join lateral jsonb_array_elements(programs.genres) as g(value)
            where ${where('genre')} and (g.value->>'lv1')::int = ${lv1}
            group by 1 order by 1`,
        );
        minors = minorRows.flatMap((row) => {
          const label = genreLabel({ lv1, lv2: row.lv2 });
          return label === null
            ? []
            : [{ key: `${lv1}.${row.lv2}`, label: label.minor ?? label.major, count: row.n }];
        });
      }
      return { total: await totalOf('genre'), items, minors };
    }
    case 'channel': {
      const rows = await rowsOf<{ id: number; name: string; n: number }>(
        db,
        sql`select channels.id::int as id, channels.name, count(*)::int as n
          from programs join channels on channels.id = programs.channel_id
          where ${where('channel')}
          group by channels.id order by channels.sort_order, channels.id`,
      );
      return {
        total: await totalOf('channel'),
        items: rows.map((row) => ({ key: String(row.id), label: row.name, count: row.n })),
        minors: [],
      };
    }
    case 'series': {
      // 2本以上ある（シリーズらしい）ものを多い順に。選んでいるシリーズは、少なくても入れる
      const rows = await rowsOf<{ id: number; name: string; n: number }>(
        db,
        sql`select series.id::int as id, series.name, count(*)::int as n
          from programs join series on series.id = programs.series_id
          where ${where('series')}
          group by series.id
          having count(*) >= 2 or series.id = ${filter.seriesId ?? 0}
          order by n desc, series.name, series.id
          limit ${FACET_SERIES_LIMIT}`,
      );
      return {
        total: await totalOf('series'),
        items: rows.map((row) => ({ key: String(row.id), label: row.name, count: row.n })),
        minors: [],
      };
    }
    case 'date': {
      const rows = await rowsOf<{ day: string; n: number }>(
        db,
        sql`select to_char(programs.start_at at time zone 'Asia/Tokyo', 'YYYY-MM-DD') as day, count(*)::int as n
          from programs where ${where('date')}
          group by 1 order by 1 desc limit ${FACET_DAYS_LIMIT}`,
      );
      return {
        total: await totalOf('date'),
        items: rows.map((row) => ({ key: row.day, label: row.day, count: row.n })),
        minors: [],
      };
    }
  }
}

/** 選んでいる条件の名前 */
export interface ConditionNames {
  /** チャンネルの名前。選んでいなければnull */
  channelName: string | null;
  /** シリーズの名前。選んでいなければnull */
  seriesName: string | null;
  /** ジャンルの名前。選んでいなければnull */
  genreName: string | null;
}

/**
 * 選んでいる条件の名前（絞り込みの表示に出す）
 *
 * @param db DB
 * @param conditions 絞り込みの条件
 * @returns 条件の名前
 */
export async function conditionNames(
  db: Database,
  conditions: ProgramConditions,
): Promise<ConditionNames> {
  const [channel, seriesRow] = await Promise.all([
    conditions.channelId === null
      ? undefined
      : db
          .select({ name: channels.name })
          .from(channels)
          .where(eq(channels.id, conditions.channelId))
          .then((rows) => rows[0]),
    conditions.seriesId === null
      ? undefined
      : db
          .select({ name: series.name })
          .from(series)
          .where(eq(series.id, conditions.seriesId))
          .then((rows) => rows[0]),
  ]);
  return {
    channelName: channel?.name ?? null,
    seriesName: seriesRow?.name ?? null,
    genreName: conditions.genre === null ? null : describeGenreFilter(conditions.genre),
  };
}

/* ---------- 一覧 ---------- */

/** 変換済みの録画1つ */
export interface MediaPart {
  /** 実体の番号 */
  id: number;
  /** 画質。分からなければnull */
  quality: string | null;
  /** 長さ（ミリ秒）。分からなければnull */
  durationMs: number | null;
  /** 録画の開始時刻。分からなければnull */
  recordedFrom: Date | null;
  /** 録画の終了時刻。分からなければnull */
  recordedTo: Date | null;
  /** 自動削除の期限。なければnull */
  expiresAt: Date | null;
  /** サムネイルがあるか */
  hasThumbnail: boolean;
  /** 再生でCMをスキップできる（CMの区間が渡る。cm-marks.ts）。「CMスキップ」の表示を出す */
  cmSkip: boolean;
}

/** 再生できるDR（放送画質）。変換済みがない番組は、これで再生へ行く */
export interface BroadcastPart {
  /** 実体の番号 */
  id: number;
  /** 実体の状態 */
  status: string;
  /** 録画の開始時刻。分からなければnull */
  recordedFrom: Date | null;
  /** 長さ（ミリ秒）。分からなければnull */
  durationMs: number | null;
  /** 再生でCMをスキップできる（MediaPartと同じ） */
  cmSkip: boolean;
  /** どの仕組みで録ったか（timeshift／reservation／edcb） */
  origin: string;
  /** サムネイルがあるか（DR（放送画質）のまま残した番組のみ。docs/design/dr-store.md §4） */
  hasThumbnail: boolean;
}

/** 録画一覧の行（1つの番組） */
export interface ProgramListItem {
  /** 番組の番号 */
  id: number;
  /** 番組名 */
  name: string;
  /** 番組の説明。なければnull */
  description: string | null;
  /** 放送の開始時刻 */
  startAt: Date;
  /** 番組の長さ（ミリ秒） */
  durationMs: number;
  /** チャンネルのID */
  channelId: number;
  /** チャンネルの名前 */
  channelName: string;
  /** 局ロゴのバージョン（`/api/channels/<id>/logo?v=`）。ロゴがまだ集まっていない局はnull */
  channelLogoVersion: number | null;
  /** 放送のジャンル（`[{ lv1, lv2 }]`）。保存してある形のまま */
  genres: unknown;
  /** 字幕があるか（分からなければnull）。イマーシブの行の「字幕」の表示に使う */
  hasCaption: boolean | null;
  /** 残した番組（自分が残したか、共通で残した。自動で消えない） */
  kept: boolean;
  /** 自分が残した（持ち主の内訳。docs/design/users.md §6） */
  keptMine: boolean;
  /** 共通で残した */
  keptCommon: boolean;
  /** 残したほかの人の名前 */
  keptOthers: string[];
  /** 残した番組のDR（放送画質）のコピーの状態。残していなければnull */
  broadcastCopy: KeepCopyState | null;
  /** DR（放送画質）のコピーの進み具合（0〜100）。進行中でなければnull */
  broadcastCopyPercent: number | null;
  /** DR（放送画質）のコピーの自動削除の期限（残すのをやめたあとに消える時期）。コピーがなければnull */
  broadcastExpiresAt: Date | null;
  /** 変換版。録画が途中で分かれた番組では複数（docs/design/skeleton.md D10）。録画の開始が早い順。変換済みがなければ空 */
  media: MediaPart[];
  /** 再生できるDR（放送画質）。録画の開始が早い順。なければ空 */
  broadcast: BroadcastPart[];
  /** 変換版が、変換中（'converting'）か変換待ち（'queued'）か。削除されていない変換版がなければnull */
  pending: 'converting' | 'queued' | null;
  /** 予約で録画した番組（DRか変換版のどれかが予約の録画）。行の「予約」の表示 */
  reserved: boolean;
  /** 番組のシリーズ。判定していない・持たない番組はnull */
  seriesId: number | null;
  /** 自分が「毎回残す」を付けているシリーズ */
  alwaysKeep: boolean;
  /** 自分がスキを付けている */
  liked: boolean;
  /** 自分の続きから再生の状態（見た割合、見終わった）。見ていない番組はnull */
  watch: WatchProgress | null;
}

/** 録画一覧の1ページ */
export interface ProgramPage {
  /** そのページの番組 */
  items: ProgramListItem[];
  /** 条件に合う番組の数 */
  total: number;
  /** ページ番号（1から） */
  page: number;
  /** ページの数 */
  pageCount: number;
}

/**
 * 録画一覧の番組（予約で録った番組と残した番組。再生できるもの）を、絞り込み（ジャンル・局・シリーズ・日付）と並べ替え（新しい順・古い順・消える日が近い順）で出す。
 * ページ番号は1から。ページが範囲を超えていれば、最後のページを返す。
 *
 * @param db DB
 * @param filter 絞り込みと並べ方・ページ
 * @param userId 「毎回残す」の状態を引く利用者のID（なければnull）
 * @returns 録画一覧の1ページ
 */
export async function listProgramPage(
  db: Database,
  filter: ProgramFilter,
  userId: number | null = null,
): Promise<ProgramPage> {
  const where = and(recordingListProgram(userId), ...conditionClauses(filter, null, false, userId));

  const [totalRow] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(programs)
    .where(where);
  const total = totalRow?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, filter.page), pageCount);
  if (total === 0) return { items: [], total, page, pageCount };

  const ids = await db
    .select({ id: programs.id })
    .from(programs)
    .where(where)
    .orderBy(...orderClauses(filter.sort))
    .limit(PAGE_SIZE)
    .offset((page - 1) * PAGE_SIZE);
  const items = await loadProgramItems(
    db,
    ids.map((row) => row.id),
    userId,
  );
  return { items, total, page, pageCount };
}

/**
 * 番組の番号の並びから、録画一覧の行に要るものをまとめて引く（並びはそのまま。見つからない番号は飛ばす）。
 * 録画一覧のページと、ホームの「続きから見る」「新しく録画された番組」「残した番組」が同じ行の形を使う。
 *
 * @param db DB
 * @param programIds 番組の番号
 * @param userId 自分の利用者のID。なければnull
 * @returns 録画一覧の行
 */
export async function loadProgramItems(
  db: Database,
  programIds: number[],
  userId: number | null = null,
): Promise<ProgramListItem[]> {
  if (programIds.length === 0) return [];

  const [
    programRows,
    mediaRows,
    broadcastRows,
    keepRows,
    copyRows,
    ruleRows,
    cmSkipMedia,
    pendingRows,
  ] = await Promise.all([
    db
      .select({
        id: programs.id,
        name: programs.name,
        description: programs.description,
        startAt: programs.startAt,
        durationMs: programs.durationMs,
        channelId: channels.id,
        channelName: channels.name,
        // 番組表と同じ選び方で、局ロゴのバージョンだけを読む（画像は別のAPIで配る）
        channelLogoVersion: sql<number | null>`(
          select sl.logo_version from station_logos sl
          where sl.network_id = ${channels.networkId}
            and sl.logo_id = ${channels.logoId}
            and sl.logo_type in (${logoDisplayTypesSql})
          order by ${logoDisplayOrder(sql.raw('sl.logo_type'))}
          limit 1
        )`,
        genres: programs.genres,
        hasCaption: programs.hasCaption,
        seriesId: programs.seriesId,
      })
      .from(programs)
      .innerJoin(channels, eq(channels.id, programs.channelId))
      .where(inArray(programs.id, programIds)),
    db
      .select({
        id: programMedia.id,
        programId: programMedia.programId,
        quality: programMedia.quality,
        durationMs: programMedia.durationMs,
        recordedFrom: programMedia.recordedFrom,
        recordedTo: programMedia.recordedTo,
        expiresAt: programMedia.expiresAt,
        hasThumbnail: sql<boolean>`${programMedia.thumbnailPath} is not null`,
        origin: recordings.origin,
      })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(readyConverted, inArray(programMedia.programId, programIds)))
      .orderBy(asc(programMedia.recordedFrom), asc(programMedia.id)),
    db
      .select({
        id: programMedia.id,
        programId: programMedia.programId,
        status: programMedia.status,
        recordedFrom: programMedia.recordedFrom,
        durationMs: programMedia.durationMs,
        origin: recordings.origin,
        hasThumbnail: sql<boolean>`${programMedia.thumbnailPath} is not null`,
      })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(
        and(
          eq(programMedia.kind, 'broadcast'),
          isNull(programMedia.deletedAt),
          inArray(programMedia.status, [...PLAYABLE_BROADCAST]),
          inArray(programMedia.programId, programIds),
        ),
      )
      .orderBy(asc(programMedia.recordedFrom), asc(programMedia.id)),
    db
      .select({
        programId: keeps.programId,
        broadcastCopy: keeps.broadcastCopy,
        broadcastCopyPercent: keeps.broadcastCopyPercent,
      })
      .from(keeps)
      .where(inArray(keeps.programId, programIds)),
    // DR（放送画質）のコピー・予約で録ったDRの期限（残すのをやめたあとの削除の時期の判定に使う）
    db
      .select({ programId: programMedia.programId, expiresAt: programMedia.expiresAt })
      .from(programMedia)
      .where(
        and(
          eq(programMedia.kind, 'broadcast'),
          inArray(programMedia.status, [...STORED_BROADCAST]),
          isNull(programMedia.deletedAt),
          inArray(programMedia.programId, programIds),
        ),
      ),
    // 自分が「毎回残す」を付けているシリーズ
    userId === null
      ? Promise.resolve([] as { seriesId: number }[])
      : db
          .select({ seriesId: seriesRules.seriesId })
          .from(seriesRules)
          .where(and(eq(seriesRules.userId, userId), eq(seriesRules.alwaysKeep, true))),
    // 「CMスキップ」の表示（番組の並びの分を1回で引く）
    loadCmSkipMedia(db, programIds),
    // 変換中・変換待ちの変換版（サムネイルのない番組に「処理中」を重ねる）
    db
      .select({ programId: programMedia.programId, status: programMedia.status })
      .from(programMedia)
      .where(
        and(
          eq(programMedia.kind, 'converted'),
          isNull(programMedia.deletedAt),
          inArray(programMedia.status, ['queued', ...CONVERTING]),
          inArray(programMedia.programId, programIds),
        ),
      ),
  ]);

  const byId = new Map(programRows.map((row) => [row.id, row]));
  const owners = await loadKeepOwnership(db, programIds, userId);
  const copyOf = new Map(keepRows.map((row) => [row.programId, row]));
  const alwaysKeepSeries = new Set(ruleRows.map((row) => row.seriesId));
  const likedIds = new Set(
    userId === null ? [] : await listLikedProgramIds(db, userId, programIds),
  );
  const copyExpiry = new Map<number, (Date | null)[]>();
  for (const row of copyRows) {
    copyExpiry.set(row.programId, [...(copyExpiry.get(row.programId) ?? []), row.expiresAt]);
  }
  const watchProgress =
    userId === null
      ? new Map<number, WatchProgress>()
      : await getWatchProgressMap(
          db,
          userId,
          programRows.map((row) => ({ id: row.id, durationMs: row.durationMs })),
        );
  const items = programIds.flatMap((id) => {
    const row = byId.get(id);
    if (row === undefined) return [];
    const media = mediaRows
      .filter((m) => m.programId === id)
      .map((m) => ({
        id: m.id,
        quality: m.quality,
        durationMs: m.durationMs,
        recordedFrom: m.recordedFrom,
        recordedTo: m.recordedTo,
        expiresAt: m.expiresAt,
        hasThumbnail: m.hasThumbnail,
        cmSkip: cmSkipMedia.has(m.id),
      }));
    const broadcast = broadcastRows
      .filter((b) => b.programId === id)
      .map((b) => ({
        id: b.id,
        status: b.status,
        recordedFrom: b.recordedFrom,
        durationMs: b.durationMs,
        cmSkip: cmSkipMedia.has(b.id),
        origin: b.origin,
        hasThumbnail: b.hasThumbnail,
      }));
    const reserved =
      broadcast.some((b) => isReservedOrigin(b.origin)) ||
      mediaRows.some((m) => m.programId === id && isReservedOrigin(m.origin));
    return [
      {
        ...row,
        reserved,
        ...keepFields(ownershipOf(owners, id), copyOf.get(id)),
        broadcastExpiresAt: earliestExpiry(copyExpiry.get(id) ?? []),
        media,
        broadcast,
        pending: pendingOf(pendingRows.filter((r) => r.programId === id)),
        alwaysKeep: row.seriesId !== null && alwaysKeepSeries.has(row.seriesId),
        liked: likedIds.has(id),
        watch: watchProgress.get(id) ?? null,
      },
    ];
  });
  return items;
}

/** 再生画面で見られる1つの実体（放送画質または変換済み） */
export interface WatchVariant {
  /** 実体の番号 */
  mediaId: number;
  /** シークバーの全長（ミリ秒）。録画中は番組の終わりまで */
  durationMs: number;
}

/** 再生画面の元になる情報 */
export interface WatchTarget {
  /** 開いた実体の番号（画面を作り直すキー） */
  mediaId: number;
  /** 番組 */
  program: {
    id: number;
    name: string;
    description: string | null;
    startAt: Date;
    durationMs: number;
    channelName: string;
  };
  /** 放送の番組情報（拡張形式・映像・音声・ジャンル・シリーズ・字幕）。保存してある形のまま */
  info: StoredProgramInfo;
  /** 元の映像の高さ（番組情報の映像から。分からなければ1080） */
  sourceHeight: number;
  /**
   * 放送画質で再生できるとき（録画中を含む）。リングの場所はwebが決めてstreamerに渡す。
   * storedは、全録中のリングではない場所にあるとき：copy（残した番組のコピー）、detached（全録から外した局のリング）。
   * availableUntilは、再生できる期限（なければnull）
   */
  broadcast:
    | (WatchVariant & {
        recording: boolean;
        stored: 'copy' | 'detached' | null;
        availableUntil: Date | null;
        /** コピー（stored = copy）の自動削除の期限。残すのをやめたあとに消える時期。ほかはnull */
        expiresAt: Date | null;
        /** 全録中のリング（stored = null）で、上書きされる見込みの時刻。ほかはnull */
        overwriteAt: Date | null;
      })
    | null;
  /** 変換済みで再生できるとき */
  converted: (WatchVariant & { quality: string | null; expiresAt: Date | null }) | null;
  /** カードの画質の表示。番組の最初の変換済みの録画のもの（開いた録画ではない。docs/design/split-recordings.md §7.3）。なければnull */
  quality: string | null;
  /** サムネイル（変換済みのもの）。なければnull */
  thumbnailMediaId: number | null;
  /** 自分が残したか、共通で残した */
  kept: boolean;
  /** 自分が残した */
  keptMine: boolean;
  /** 共通で残した */
  keptCommon: boolean;
  /** 残したほかの人の名前 */
  keptOthers: string[];
  /** 残した番組の放送画質のコピーの状態。残していない番組、放送画質を残さない番組はnull */
  broadcastCopy: KeepCopyState | null;
  /** 進行中（copying）の進み具合（0〜100）。それ以外はnull */
  broadcastCopyPercent: number | null;
  /** 予約で録画した番組（開いた記録のDRか変換版が予約の録画）。「予約」の表示と案内に使う */
  reserved: boolean;
  /**
   * 「削除する」を出せるか：予約で録った実体があり、録画中でない（docs/design/reservation.md §6.2.1）。
   * 全録の番組は自動削除のみなのでfalse
   */
  deletableByHand: boolean;
  /** この録画の頭が、番組の先頭より何ミリ秒後か（続きから再生の位置を放送の時間軸に直すのに使う） */
  recordOffsetMs: number;
  /**
   * 番組のすべての再生できる録画（録画の開始が早い順）。ダウンロードの見出しに使う。`timeline`は前の録画にすっぽり入る録画を
   * 外すが、ダウンロードできるファイルは減らさないので、ここには外れた録画も入る（docs/design/split-recordings.md §6.5）
   */
  downloadParts: DownloadPart[];
  /**
   * 番組のすべての録画を放送の時間で並べた線（docs/design/split-recordings.md §3）。プレーヤーはこの線で動く。
   * 再生できる録画が1つもなければnullだが、開いた実体が再生できるのでふつうはある
   */
  timeline: WatchTimeline | null;
  /**
   * 開いた録画1つ分だけの線（録画が1つの番組では`timeline`と同じ）。`timeline`がnullのときの代わり。
   * 前の録画との重なりで`timeline`から外れる録画でも、開いた録画はここでは必ず線になる
   */
  openTimeline: WatchTimeline;
  /**
   * CMの区間（実体ごとに、その実体の頭からの秒。docs/design/cm-detection.md §4.9）。調べていない・調べ中・結果を
   * 使わない・局がロゴを使うのをやめた・録画中ならnull。プレーヤーは区間がなければ何も出さない
   */
  cm: WatchCmSegments | null;
}

/**
 * 再生画面の元になる情報。開いた実体（放送画質または変換済み）と同じ記録の、もう一方も集める。
 * 再生できる実体が1つもなければnull（番組表から来て、すでに消えていたとき）。
 *
 * @param db DB
 * @param mediaId 開いた実体の番号
 * @param userId 自分の利用者のID。なければnull
 * @returns 再生画面の元になる情報。なければnull
 */
export async function getWatchTarget(
  db: Database,
  mediaId: number,
  userId: number | null = null,
): Promise<WatchTarget | null> {
  const [row] = await db
    .select({
      media: programMedia,
      programId: programs.id,
      name: programs.name,
      description: programs.description,
      startAt: programs.startAt,
      endAt: programs.endAt,
      programDurationMs: programs.durationMs,
      channelName: channels.name,
      channelId: channels.id,
      extended: programs.extended,
      genres: programs.genres,
      video: programs.video,
      audios: programs.audios,
      series: programs.eitSeries,
      hasCaption: programs.hasCaption,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(and(eq(programMedia.id, mediaId), isNull(programMedia.deletedAt)));
  if (row === undefined) return null;

  const [allMedia, keepRow, [reservationRecording]] = await Promise.all([
    db
      .select({ ...getTableColumns(programMedia), origin: recordings.origin })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(eq(programMedia.programId, row.programId), isNull(programMedia.deletedAt)))
      .orderBy(asc(programMedia.recordedFrom), asc(programMedia.id)),
    db
      .select({
        broadcastCopy: keeps.broadcastCopy,
        broadcastCopyPercent: keeps.broadcastCopyPercent,
      })
      .from(keeps)
      .where(eq(keeps.programId, row.programId)),
    db
      .select({ id: reservations.id })
      .from(reservations)
      .where(and(eq(reservations.programId, row.programId), eq(reservations.status, 'recording')))
      .limit(1),
  ]);

  // 同じ録画（録画の1回分）の実体
  const partKey = (m: MediaRow): string => `recording/${m.recordingId}`;
  const key = partKey(row.media);
  const part = allMedia.filter((m) => partKey(m) === key);
  const broadcastRow = part.find(isPlayableBroadcastRow);
  const convertedRow = part.find(isPlayableConverted);
  if (broadcastRow === undefined && convertedRow === undefined) return null;

  const recording = broadcastRow !== undefined && isRecordingBroadcast(broadcastRow.status);
  const broadcastStart = broadcastRow?.recordedFrom ?? row.startAt;
  const broadcastDurationMs = recording
    ? Math.max(row.programDurationMs, row.endAt.getTime() - broadcastStart.getTime())
    : (broadcastRow?.durationMs ?? row.programDurationMs);

  // 録画（記録）ごとの実体
  const parts = new Map<string, MediaRow[]>();
  for (const m of allMedia) parts.set(partKey(m), [...(parts.get(partKey(m)) ?? []), m]);

  const cm = await loadWatchCmSegments(db, {
    channelId: row.channelId,
    broadcast:
      broadcastRow === undefined ? null : { ...broadcastRow, durationMs: broadcastDurationMs },
    converted:
      convertedRow === undefined
        ? null
        : { ...convertedRow, durationMs: convertedRow.durationMs ?? row.programDurationMs },
  });

  // 線：録画ごとに実体とCMの区間を集める。開いた録画のCMの区間は上で読んだものを使う
  const timelineInputs: TimelinePartInput[] = await Promise.all(
    [...parts.entries()].map(async ([partId, list]): Promise<TimelinePartInput> => {
      const base = toPartInput(partId, list);
      const broadcastPick = list.find(isPlayableBroadcastRow);
      const convertedPick = list.find(isPlayableConverted);
      const partCm =
        partId === key
          ? cm
          : await loadWatchCmSegments(db, {
              channelId: row.channelId,
              broadcast:
                broadcastPick === undefined
                  ? null
                  : {
                      ...broadcastPick,
                      durationMs: broadcastPick.durationMs ?? row.programDurationMs,
                    },
              converted:
                convertedPick === undefined
                  ? null
                  : {
                      ...convertedPick,
                      durationMs: convertedPick.durationMs ?? row.programDurationMs,
                    },
            });
      return { ...base, cm: partCm };
    }),
  );
  const timelineProgram = {
    startAt: row.startAt,
    endAt: row.endAt,
    durationMs: row.programDurationMs,
  };
  const timeline = buildWatchTimeline(timelineInputs, timelineProgram);
  const openInput = timelineInputs.find((input) => input.key === key);
  if (openInput === undefined) return null;
  // 長さが分からず0になる録画でも、開いた録画は番組の長さで線にする（再生できなくならないように）
  const openTimeline =
    buildWatchTimeline([openInput], timelineProgram) ??
    buildWatchTimeline(
      [
        {
          ...openInput,
          recordedTo: null,
          broadcast:
            openInput.broadcast === null ? null : { ...openInput.broadcast, durationMs: null },
          converted:
            openInput.converted === null ? null : { ...openInput.converted, durationMs: null },
        },
      ],
      timelineProgram,
    );
  if (openTimeline === null) return null;
  const firstConvertedId = (timeline ?? openTimeline).parts.find((p) => p.converted !== null)
    ?.converted?.mediaId;
  const firstQuality = allMedia.find((m) => m.id === firstConvertedId)?.quality ?? null;

  return {
    mediaId: row.media.id,
    program: {
      id: row.programId,
      name: row.name,
      description: row.description,
      startAt: row.startAt,
      durationMs: row.programDurationMs,
      channelName: row.channelName,
    },
    info: {
      extended: row.extended,
      genres: row.genres,
      video: row.video,
      audios: row.audios,
      series: row.series,
      hasCaption: row.hasCaption,
      name: row.name,
    },
    sourceHeight: sourceHeightOf(describeVideo(row.video)?.resolution),
    broadcast:
      broadcastRow === undefined
        ? null
        : {
            mediaId: broadcastRow.id,
            durationMs: broadcastDurationMs,
            recording,
            // 残した番組のコピーと予約で録ったDRは、どちらもarchiveのファイル（同じ扱い）
            stored:
              isStoredBroadcast(broadcastRow.status) || broadcastRow.status === 'recording_file'
                ? 'copy'
                : broadcastRow.status === 'detached'
                  ? 'detached'
                  : null,
            availableUntil: broadcastRow.status === 'detached' ? broadcastRow.expiresAt : null,
            expiresAt: isStoredBroadcast(broadcastRow.status) ? broadcastRow.expiresAt : null,
            overwriteAt:
              broadcastRow.status === 'recording' || broadcastRow.status === 'available'
                ? broadcastRow.estimatedOverwriteAt
                : null,
          },
    converted:
      convertedRow === undefined
        ? null
        : {
            mediaId: convertedRow.id,
            durationMs: convertedRow.durationMs ?? row.programDurationMs,
            quality: convertedRow.quality,
            expiresAt: convertedRow.expiresAt,
          },
    quality: firstQuality,
    // 変換済みのサムネイルを先に、なければDR（放送画質）のまま残した番組のサムネイル（docs/design/dr-store.md §4）
    thumbnailMediaId:
      convertedRow?.thumbnailPath != null && convertedRow.thumbnailPath !== ''
        ? convertedRow.id
        : broadcastRow?.thumbnailPath != null &&
            broadcastRow.thumbnailPath !== '' &&
            isStoredBroadcast(broadcastRow.status)
          ? broadcastRow.id
          : null,
    ...keepFields(await loadKeepOwnershipOf(db, row.programId, userId), keepRow[0]),
    reserved: part.some((m) => isReservedOrigin(m.origin)),
    deletableByHand:
      judgeManualDelete(allMedia, { reservationRecording: reservationRecording !== undefined })
        .kind === 'ok',
    recordOffsetMs: recordOffsetMs(
      (convertedRow ?? broadcastRow)?.recordedFrom ?? null,
      row.startAt,
    ),
    downloadParts: toDownloadParts(timelineInputs),
    timeline,
    openTimeline,
    cm,
  };
}

/**
 * 再生を始めるときの入力。場所はDBの値だけで決める（利用者の入力からは作らない）。
 * 変換済み（`converted`）、DR（放送画質。全録のリング）、残した番組のDRのコピー、全録から外した局のDR
 */
export type PlaybackSource =
  | {
      kind: 'converted';
      mediaId: number;
      /** DBのpath（絶対パス） */
      path: string;
      sourceHeight: number;
      /** 主音声を送るチャンネル数（番組の主音声が5.1chなら6） */
      audioChannels: PlaybackAudioChannels;
    }
  | {
      kind: 'broadcast';
      mediaId: number;
      recorder: string;
      recordId: number;
      /** 局の全録の録画先から決めたリングのファイル。録画先がなければnull */
      ring: { tsFile: string; dataFile: string } | null;
      sourceHeight: number;
      /** 主音声を送るチャンネル数（番組の主音声が5.1chなら6） */
      audioChannels: PlaybackAudioChannels;
    }
  | {
      /** 残した番組の放送画質のコピー（archiveのファイル） */
      kind: 'broadcast_copy';
      mediaId: number;
      path: string;
      durationSec: number;
      sourceHeight: number;
      /** 主音声を送るチャンネル数（番組の主音声が5.1chなら6） */
      audioChannels: PlaybackAudioChannels;
      /** 録画中の予約のファイル（伸びている。始めから再生する。docs/design/reservation.md §16）。durationSecは録画の開始からの秒 */
      growing?: true;
    }
  | {
      /** 全録から外した局の放送画質（orphan/ に移したリングのファイル）。mirakcはもう知らない */
      kind: 'broadcast_detached';
      mediaId: number;
      recordId: number;
      ring: { tsFile: string; dataFile: string };
      sizeBytes: number;
      durationSec: number;
      sourceHeight: number;
      /** 主音声を送るチャンネル数（番組の主音声が5.1chなら6） */
      audioChannels: PlaybackAudioChannels;
    };

/**
 * 再生できる実体（放送画質または変換済み）の再生元。再生できなければnull
 *
 * @param db DB
 * @param mediaId 実体の番号
 * @returns 再生元。再生できなければnull
 */
export async function getPlaybackSource(
  db: Database,
  mediaId: number,
): Promise<PlaybackSource | null> {
  const [row] = await db
    .select({
      media: programMedia,
      recording: recordings,
      video: programs.video,
      audios: programs.audios,
      programId: programs.id,
      programDurationMs: programs.durationMs,
      mirakcServiceId: channels.mirakcServiceId,
      ringPath: storages.path,
      ringKind: storages.kind,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .leftJoin(storages, eq(storages.id, channels.ringStorageId))
    .where(eq(programMedia.id, mediaId));
  if (row === undefined) return null;
  const sourceHeight = sourceHeightOf(describeVideo(row.video)?.resolution);
  const audioChannels = playbackAudioChannelsOf(row.audios);

  if (isPlayableConverted(row.media) && row.media.path !== null) {
    return { kind: 'converted', mediaId, path: row.media.path, sourceHeight, audioChannels };
  }
  const durationSec = (row.media.durationMs ?? 0) / 1000;
  if (
    row.media.kind === 'broadcast' &&
    row.media.deletedAt === null &&
    row.media.status === 'recording_file' &&
    row.media.path !== null
  ) {
    // 録画中の予約のファイル：streamerが伸びるファイルとして読む（長さは使わない。スキーマが正の数を求める）
    const sinceSec = (Date.now() - (row.media.recordedFrom ?? new Date()).getTime()) / 1000;
    return {
      kind: 'broadcast_copy',
      mediaId,
      path: row.media.path,
      durationSec: Math.max(1, sinceSec),
      sourceHeight,
      audioChannels,
      growing: true,
    };
  }
  if (
    row.media.kind === 'broadcast' &&
    row.media.deletedAt === null &&
    isStoredBroadcast(row.media.status) &&
    row.media.path !== null &&
    durationSec > 0
  ) {
    // 行の長さが番組より明らかに短ければ警告だけ出す（全長は行の値のまま。補わない。理由はcopy-duration.ts）
    warnIfCopyDurationShort({
      mediaId,
      programId: row.programId,
      copyDurationMs: row.media.durationMs,
      programDurationMs: row.programDurationMs,
    });
    return {
      kind: 'broadcast_copy',
      mediaId,
      path: row.media.path,
      durationSec,
      sourceHeight,
      audioChannels,
    };
  }
  if (
    row.media.kind === 'broadcast' &&
    row.media.deletedAt === null &&
    row.media.status === 'detached' &&
    row.media.path !== null &&
    row.media.dataPath !== null &&
    row.recording.mirakcRecordId !== null &&
    (row.media.sizeBytes ?? 0) > 0 &&
    durationSec > 0
  ) {
    return {
      kind: 'broadcast_detached',
      mediaId,
      recordId: row.recording.mirakcRecordId,
      ring: { tsFile: row.media.path, dataFile: row.media.dataPath },
      sizeBytes: row.media.sizeBytes ?? 0,
      durationSec,
      sourceHeight,
      audioChannels,
    };
  }
  if (
    isPlayableBroadcastRow(row.media) &&
    !isStoredBroadcast(row.media.status) &&
    row.media.status !== 'detached' &&
    row.recording.mirakcRecorder !== null &&
    row.recording.mirakcRecordId !== null
  ) {
    return {
      kind: 'broadcast',
      mediaId,
      recorder: row.recording.mirakcRecorder,
      recordId: row.recording.mirakcRecordId,
      ring:
        row.ringPath !== null && row.ringKind === 'ring'
          ? ringFilesOf(row.ringPath, row.mirakcServiceId)
          : null,
      sourceHeight,
      audioChannels,
    };
  }
  return null;
}

/** ダウンロードの対象。場所は再生と同じ（DBの値のみ）。ファイル名は「放送日_局_番組名.ts」 */
export interface DownloadTarget {
  /** 再生元 */
  source: PlaybackSource;
  /** 番組の番号 */
  programId: number;
  /** ダウンロードするファイルの名前 */
  fileName: string;
  /** いま録画しているDR（放送画質）。録画が完了するまでダウンロードできない */
  recording: boolean;
}

/**
 * ダウンロードできる実体（変換済みまたはDR（放送画質））の対象。なければnull
 *
 * @param db DB
 * @param mediaId 実体の番号
 * @returns ダウンロードの対象。なければnull
 */
export async function getDownloadTarget(
  db: Database,
  mediaId: number,
): Promise<DownloadTarget | null> {
  const source = await getPlaybackSource(db, mediaId);
  if (source === null) return null;
  const [row] = await db
    .select({
      kind: programMedia.kind,
      status: programMedia.status,
      programId: programs.id,
      programName: programs.name,
      startAt: programs.startAt,
      channelName: channels.name,
    })
    .from(programMedia)
    .innerJoin(programs, eq(programs.id, programMedia.programId))
    .innerJoin(channels, eq(channels.id, programs.channelId))
    .where(eq(programMedia.id, mediaId));
  if (row === undefined) return null;
  return {
    source,
    programId: row.programId,
    fileName: downloadFileName({
      startAt: row.startAt,
      channelName: row.channelName,
      programName: row.programName,
    }),
    recording: row.kind === 'broadcast' && isRecordingBroadcast(row.status),
  };
}

/**
 * サムネイルの場所だけ（`/api/thumbnails/<id>`用）。変換版が再生できる状態のとき、または保存先にファイルのある
 * DR（放送画質。コピーしたものと予約で録ったもの。DRのまま残した番組のサムネイル、docs/design/dr-store.md §4）のときだけ返す
 *
 * @param db DB
 * @param mediaId 実体の番号
 * @returns サムネイルのパス。なければnull
 */
export async function getThumbnailPath(db: Database, mediaId: number): Promise<string | null> {
  const [row] = await db
    .select({ path: programMedia.thumbnailPath })
    .from(programMedia)
    .where(
      and(
        eq(programMedia.id, mediaId),
        or(
          readyConverted,
          and(
            eq(programMedia.kind, 'broadcast'),
            inArray(programMedia.status, [...STORED_BROADCAST]),
            isNull(programMedia.deletedAt),
            isNotNull(programMedia.path),
          ),
        ),
      ),
    );
  return row?.path ?? null;
}
