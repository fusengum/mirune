/**
 * 番組表の「日」の決め方。副作用のない関数だけを置く。
 *
 * - 1日は放送日の区切りの午前5時から翌午前5時までの24時間。深夜0〜5時の番組は前の日に含まれる
 *   （テレビ欄と同じ）。
 * - 日は日本時間の`YYYY-MM-DD`（`GuideDay`）で持つ。
 *
 * @module
 */

import { jstAt, jstDateKey } from '@mirune/shared/domain';

/** 番組表の日。日本時間の`YYYY-MM-DD` */
export type GuideDay = string;

/** 放送日の区切り（日本時間の時） */
export const DAY_START_HOUR = 5;
/** 1日の長さ（分） */
export const MINUTES_PER_DAY = 24 * 60;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** 先（番組情報だけがある日）へ進む日数の上限。過去へさかのぼる日数に上限はない（いちばん古い録画の日まで） */
export const MAX_FUTURE_DAYS = 7;

/**
 * 数を2桁にそろえる。
 *
 * @param n 0以上の整数
 * @returns 2桁にそろえた文字列
 */
function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * UTCの日付を`GuideDay`にする。
 *
 * @param utcMs UTCの時刻（エポックからのミリ秒）
 * @returns `YYYY-MM-DD`
 */
function format(utcMs: number): GuideDay {
  const d = new Date(utcMs);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * その時刻が属する放送日を求める。
 *
 * @param at 時刻
 * @returns 放送日
 */
export function broadcastDayOf(at: Date): GuideDay {
  return jstDateKey(at.getTime() - DAY_START_HOUR * HOUR_MS);
}

/**
 * 文字列を放送日として読む。
 *
 * @param value URLのクエリなどの値
 * @returns `YYYY-MM-DD`として読める実在の日のみ。それ以外はnull
 */
export function parseGuideDay(value: string | string[] | undefined): GuideDay | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(ms) || format(ms) !== value ? null : value;
}

/**
 * その日の始まり（午前5時）を求める。
 *
 * @param day 放送日
 * @returns その日の始まりの時刻
 */
export function dayStart(day: GuideDay): Date {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return jstAt(year, month, date, DAY_START_HOUR);
}

/**
 * その日の終わり（翌午前5時）を求める。次の日の始まりと同じ。
 *
 * @param day 放送日
 * @returns その日の終わりの時刻
 */
export function dayEnd(day: GuideDay): Date {
  return new Date(dayStart(day).getTime() + DAY_MS);
}

/**
 * 放送日を、指定した日数だけ進める。
 *
 * @param day 放送日
 * @param days 進める日数（負なら戻す）
 * @returns 進めた放送日
 */
export function addDays(day: GuideDay, days: number): GuideDay {
  return format(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS);
}

/**
 * 2つの放送日の間の日数を求める。
 *
 * @param from 始めの放送日
 * @param to 終わりの放送日
 * @returns `to`が`from`の何日後か
 */
export function dayDiff(from: GuideDay, to: GuideDay): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** 表に出す日の範囲 */
export interface GuideRange {
  /** いちばん古い日 */
  first: GuideDay;
  /** いちばん新しい日 */
  last: GuideDay;
}

/**
 * 表に出す日の範囲を決める。
 * - 始まり：全録している局の、録画が残っている（変換版か放送画質が消えていない）いちばん古い番組の日。さかのぼる日数に上限はない
 * - 終わり：番組情報があるいちばん先の日。今日から最大7日先まで
 * - 録画も番組情報もなければ今日だけ。範囲は必ず今日を含む
 *
 * @param input 現在の時刻と、録画が残っているいちばん古い番組・番組情報があるいちばん新しい番組の開始
 * @returns 表に出す日の範囲
 */
export function guideRange(input: {
  now: Date;
  /** 全録している局の、録画が残っているいちばん古い番組の開始。なければnull */
  earliestRecordedStart: Date | null;
  /** 番組情報があるいちばん新しい番組の開始。なければnull */
  latestProgramStart: Date | null;
}): GuideRange {
  const today = broadcastDayOf(input.now);
  const earliest =
    input.earliestRecordedStart === null ? today : broadcastDayOf(input.earliestRecordedStart);
  const latest =
    input.latestProgramStart === null ? today : broadcastDayOf(input.latestProgramStart);
  const newest = addDays(today, MAX_FUTURE_DAYS);
  const first = earliest < today ? earliest : today;
  const last = latest > newest ? newest : latest > today ? latest : today;
  return { first, last };
}

/**
 * 範囲に含まれる日を、古い順に並べる。
 *
 * @param range 日の範囲
 * @returns 放送日の一覧
 */
export function listDays(range: GuideRange): GuideDay[] {
  const days: GuideDay[] = [];
  for (let day = range.first; day <= range.last; day = addDays(day, 1)) days.push(day);
  return days;
}

/**
 * 指定された日を範囲に収める。指定がなければ今日にする。
 *
 * @param requested 指定された日。なければnull
 * @param range 日の範囲
 * @param today 今日の放送日
 * @returns 範囲に収めた放送日
 */
export function resolveGuideDay(
  requested: GuideDay | null,
  range: GuideRange,
  today: GuideDay,
): GuideDay {
  const day = requested ?? today;
  if (day < range.first) return range.first;
  if (day > range.last) return range.last;
  return day;
}

const weekday = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', weekday: 'short' });

/**
 * 日付のタブの名前を作る。`11/5（木）`の形で、今日なら`11/6（金）今日`にする。
 *
 * @param day 放送日
 * @param today 今日の放送日
 * @returns タブの名前
 */
export function formatDayTab(day: GuideDay, today: GuideDay): string {
  const [, month = '', date = ''] = day.split('-');
  const label = weekday.format(new Date(Date.parse(`${day}T12:00:00+09:00`)));
  return `${Number(month)}/${Number(date)}（${label}）${day === today ? '今日' : ''}`;
}

/**
 * 時刻の軸の見出しを返す（午前5時から始まり、23の次は0）。
 *
 * @returns 時（0〜23）を午前5時から並べた24個
 */
export function hourLabels(): number[] {
  return Array.from({ length: 24 }, (_, i) => (DAY_START_HOUR + i) % 24);
}

/**
 * その日の始まりから、何分後かを求める。
 *
 * @param day 放送日
 * @param at 時刻
 * @returns 日の始まりからの分。日の外なら範囲外の値（負か1440以上）
 */
export function minutesFromDayStart(day: GuideDay, at: Date): number {
  return (at.getTime() - dayStart(day).getTime()) / 60_000;
}

/**
 * 開いたときに、表をどこまで送っておくかを決める。「いま」の1時間前、今日でなければ18時にする。
 *
 * @param now 現在の時刻
 * @param day 表示する放送日
 * @returns 日の始まりからの分
 */
export function initialScrollMinute(now: Date, day: GuideDay): number {
  const minutes = minutesFromDayStart(day, now);
  if (minutes >= 0 && minutes < MINUTES_PER_DAY) return Math.max(0, minutes - 60);
  return (18 - DAY_START_HOUR) * 60;
}
