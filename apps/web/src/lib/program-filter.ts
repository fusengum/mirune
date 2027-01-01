/**
 * 録画一覧と検索の絞り込みの条件。URLとの行き来と、画面の言葉を決める。副作用のない関数だけ。
 * 条件はURLに持つので、戻る・共有・再読み込みで同じ一覧に戻る。
 *
 * @see docs/design/search-browse.md
 * @module
 */
import { genreLabel } from '@mirune/shared/domain';
import { addDays, parseGuideDay } from './guide-time';

/** URLのクエリ（Next.jsの`searchParams`） */
export type SearchParams = Record<string, string | string[] | undefined>;

/** 並べ替え：新しい順、古い順、削除される日が近い順 */
export const programSorts = ['new', 'old', 'expiry'] as const;
/** 並べ替えの種類 */
export type ProgramSort = (typeof programSorts)[number];

/** 並べ替えの画面の名前 */
export const programSortLabels: Record<ProgramSort, string> = {
  new: '新しい順',
  old: '古い順',
  expiry: '削除される日が近い順',
};

/** 左の分類の方法 */
export const programAxes = ['genre', 'channel', 'series', 'date'] as const;
/** 左の分類の方法の種類 */
export type ProgramAxis = (typeof programAxes)[number];

/** 左の分類の方法の画面の名前 */
export const programAxisLabels: Record<ProgramAxis, string> = {
  genre: 'ジャンル',
  channel: 'チャンネル',
  series: 'シリーズ',
  date: '日付',
};

/** ジャンル：大分類のみ（lv2がnull）か、中分類まで */
export interface GenreFilter {
  /** 大分類（0〜15） */
  lv1: number;
  /** 中分類（0〜15）。大分類のみのときはnull */
  lv2: number | null;
}

/** 録画一覧と検索に共通の絞り込み */
export interface ProgramConditions {
  /** ジャンル。なければnull */
  genre: GenreFilter | null;
  /** チャンネルのID。なければnull */
  channelId: number | null;
  /** シリーズのID。なければnull */
  seriesId: number | null;
  /** 日付の範囲（日本時間の暦の日、`YYYY-MM-DD`。両端を含む）。片方だけでもよい */
  from: string | null;
  /** 日付の範囲の終わり。`from`と同じ形 */
  to: string | null;
  /** 残した番組のみ（ホームの「残した番組」の入口。URLは`kept=1`） */
  kept: boolean;
  /** 予約で録画した番組のみ（予約の一覧の入口。URLは`reserved=1`。docs/design/reservation.md §3.4） */
  reserved: boolean;
}

/** 録画一覧の絞り込みと、並べ方・ページ */
export interface ProgramFilter extends ProgramConditions {
  /** 並べ替え */
  sort: ProgramSort;
  /** 左の分類の方法 */
  axis: ProgramAxis;
  /** ページ（1から） */
  page: number;
}

/** 並べ替えの既定 */
export const DEFAULT_SORT: ProgramSort = 'new';
/** 左の分類の方法の既定 */
export const DEFAULT_AXIS: ProgramAxis = 'genre';

const first = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/**
 * 数字だけの文字列を正の整数に。それ以外はnull
 *
 * @param value クエリの値
 * @returns 正の整数。読めなければnull
 */
export function positiveInt(value: string | string[] | undefined): number | null {
  const text = first(value);
  if (text === undefined || !/^\d{1,15}$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/**
 * `7`または`7.0`（大分類.中分類）。読めなければnull
 *
 * @param value クエリの値
 * @returns ジャンル。読めなければnull
 * @example
 * parseGenre('7.0'); // { lv1: 7, lv2: 0 }
 */
export function parseGenre(value: string | string[] | undefined): GenreFilter | null {
  const text = first(value);
  const match = text === undefined ? null : /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(text);
  if (match === null) return null;
  const lv1 = Number(match[1]);
  const lv2 = match[2] === undefined ? null : Number(match[2]);
  if (lv1 > 15 || (lv2 !== null && lv2 > 15)) return null;
  return { lv1, lv2 };
}

/**
 * ジャンルをクエリの値にする
 *
 * @param genre ジャンル
 * @returns `7`または`7.0`の形の文字列
 */
export const genreParam = (genre: GenreFilter): string =>
  genre.lv2 === null ? String(genre.lv1) : `${genre.lv1}.${genre.lv2}`;

/**
 * 日付の範囲を読む。実在しない日は無いものとし、始まりが終わりより後なら入れ替える
 *
 * @param from 範囲の始まり（`YYYY-MM-DD`）
 * @param to 範囲の終わり（`YYYY-MM-DD`）
 * @returns 範囲。読めなければ各々null
 */
export function parseDateRange(
  from: string | string[] | undefined,
  to: string | string[] | undefined,
): { from: string | null; to: string | null } {
  let a = parseGuideDay(first(from));
  let b = parseGuideDay(first(to));
  if (a !== null && b !== null && a > b) [a, b] = [b, a];
  return { from: a, to: b };
}

/**
 * 絞り込みの条件（録画一覧と検索で共通）をURLの検索条件から読む
 *
 * @param query URLのクエリ
 * @returns 絞り込みの条件
 */
export function parseConditions(query: SearchParams): ProgramConditions {
  const range = parseDateRange(query.from, query.to);
  return {
    genre: parseGenre(query.genre),
    channelId: positiveInt(query.channel),
    seriesId: positiveInt(query.series),
    from: range.from,
    to: range.to,
    kept: first(query.kept) === '1',
    reserved: first(query.reserved) === '1',
  };
}

/**
 * 録画一覧の絞り込みと並べ方・ページをURLの検索条件から読む
 *
 * @param query URLのクエリ
 * @returns 絞り込みと並べ方・ページ
 */
export function parseProgramFilter(query: SearchParams): ProgramFilter {
  const sort = first(query.sort);
  const axis = first(query.by);
  return {
    ...parseConditions(query),
    sort: (programSorts as readonly string[]).includes(sort ?? '')
      ? (sort as ProgramSort)
      : DEFAULT_SORT,
    axis: (programAxes as readonly string[]).includes(axis ?? '')
      ? (axis as ProgramAxis)
      : DEFAULT_AXIS,
    page: positiveInt(query.page) ?? 1,
  };
}

/**
 * 条件をURLの検索条件にする（既定の値は省く）
 *
 * @param conditions 絞り込みの条件
 * @returns URLの検索条件
 */
export function conditionsToParams(conditions: ProgramConditions): URLSearchParams {
  const params = new URLSearchParams();
  if (conditions.genre !== null) params.set('genre', genreParam(conditions.genre));
  if (conditions.channelId !== null) params.set('channel', String(conditions.channelId));
  if (conditions.seriesId !== null) params.set('series', String(conditions.seriesId));
  if (conditions.from !== null) params.set('from', conditions.from);
  if (conditions.to !== null) params.set('to', conditions.to);
  if (conditions.kept) params.set('kept', '1');
  if (conditions.reserved) params.set('reserved', '1');
  return params;
}

/**
 * 絞り込みと並べ方・ページをURLの検索条件にする（既定の値は省く）
 *
 * @param filter 絞り込みと並べ方・ページ
 * @returns URLの検索条件
 */
export function filterToParams(filter: ProgramFilter): URLSearchParams {
  const params = conditionsToParams(filter);
  if (filter.sort !== DEFAULT_SORT) params.set('sort', filter.sort);
  if (filter.axis !== DEFAULT_AXIS) params.set('by', filter.axis);
  if (filter.page > 1) params.set('page', String(filter.page));
  return params;
}

/**
 * 録画一覧のURL。`patch`で条件を変える。条件を変えたときはページを1に戻す
 * （ページだけを変えるときは`page`を渡す）。
 *
 * @param filter いまの絞り込みと並べ方・ページ
 * @param patch 変える項目
 * @returns 録画一覧のURL
 */
export function programsHref(filter: ProgramFilter, patch: Partial<ProgramFilter> = {}): string {
  const next: ProgramFilter = { ...filter, ...patch };
  if (patch.page === undefined) next.page = 1;
  const text = filterToParams(next).toString();
  return text === '' ? '/programs' : `/programs?${text}`;
}

/**
 * 範囲の言葉：`11/5`、`11/1〜11/5`、`11/1から`、`11/5まで`
 *
 * @param from 範囲の始まり（`YYYY-MM-DD`）。なければnull
 * @param to 範囲の終わり（`YYYY-MM-DD`）。なければnull
 * @returns 言葉。範囲がなければnull
 */
export function describeDateRange(from: string | null, to: string | null): string | null {
  const label = (day: string): string => {
    const [, m, d] = day.split('-');
    return `${Number(m)}/${Number(d)}`;
  };
  if (from === null && to === null) return null;
  if (from !== null && to !== null)
    return from === to ? label(from) : `${label(from)}〜${label(to)}`;
  return from !== null ? `${label(from)}から` : `${label(to ?? '')}まで`;
}

/**
 * ジャンルの条件の名前：`アニメ・特撮`、`アニメ・特撮 / 国内アニメ`
 *
 * @param genre ジャンル
 * @returns 名前。分からなければnull
 */
export function describeGenreFilter(genre: GenreFilter): string | null {
  return (
    genreLabel({ lv1: genre.lv1, lv2: genre.lv2 ?? 15 })?.[genre.lv2 === null ? 'major' : 'text'] ??
    null
  );
}

/**
 * 日本時間の暦の日の始まり（その日の0時）。終わりは翌日の0時
 *
 * @param day 日（`YYYY-MM-DD`）
 * @returns その日の0時
 */
export function calendarDayStart(day: string): Date {
  return new Date(`${day}T00:00:00+09:00`);
}

/**
 * 日付の範囲を、開始時刻の`[以上, 未満)`にする。範囲がなければnull
 *
 * @param from 範囲の始まり（`YYYY-MM-DD`）。なければnull
 * @param to 範囲の終わり（`YYYY-MM-DD`）。なければnull
 * @returns 開始時刻の下限（以上）と上限（未満）
 */
export function dateRangeBounds(
  from: string | null,
  to: string | null,
): { gte: Date | null; lt: Date | null } {
  return {
    gte: from === null ? null : calendarDayStart(from),
    lt: to === null ? null : calendarDayStart(addDays(to, 1)),
  };
}

/**
 * 絞り込みの条件が1つでもある
 *
 * @param c 絞り込みの条件
 * @returns 条件があるときはtrue
 */
export const hasConditions = (c: ProgramConditions): boolean =>
  c.genre !== null ||
  c.channelId !== null ||
  c.seriesId !== null ||
  c.from !== null ||
  c.to !== null ||
  c.kept ||
  c.reserved;

/**
 * 条件のない、新しい順の最初のページ
 *
 * @param patch 変える項目
 * @returns 絞り込みと並べ方・ページ
 */
export function defaultProgramFilter(patch: Partial<ProgramFilter> = {}): ProgramFilter {
  return {
    genre: null,
    channelId: null,
    seriesId: null,
    from: null,
    to: null,
    kept: false,
    reserved: false,
    sort: DEFAULT_SORT,
    axis: DEFAULT_AXIS,
    page: 1,
    ...patch,
  };
}

const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'] as const;

/**
 * 日の言葉
 *
 * @param day 日（`YYYY-MM-DD`）
 * @returns 月日と曜日
 * @example
 * formatDayLabel('2026-11-05'); // '11/5（木）'
 */
export function formatDayLabel(day: string): string {
  const [, m, d] = day.split('-');
  const weekday = WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()] ?? '';
  return `${Number(m)}/${Number(d)}（${weekday}）`;
}

/** 検索のジャンルの選択肢の大分類1つと、その中分類 */
export interface GenreOptionGroup {
  /** 大分類 */
  major: { value: string; label: string };
  /** 中分類 */
  minors: { value: string; label: string }[];
}

/**
 * 検索のジャンルの選択肢：大分類ごとに、その中分類を並べる（予備・拡張は出さない）
 *
 * @returns 大分類ごとの選択肢
 */
export function genreOptionGroups(): GenreOptionGroup[] {
  const groups: GenreOptionGroup[] = [];
  for (let lv1 = 0; lv1 <= 15; lv1 += 1) {
    const major = genreLabel({ lv1, lv2: 15 });
    if (major === null) continue;
    const minors: GenreOptionGroup['minors'] = [];
    for (let lv2 = 0; lv2 <= 14; lv2 += 1) {
      const minor = genreLabel({ lv1, lv2 })?.minor;
      if (minor != null) minors.push({ value: `${lv1}.${lv2}`, label: minor });
    }
    groups.push({ major: { value: String(lv1), label: major.major }, minors });
  }
  return groups;
}
