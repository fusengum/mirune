/**
 * 日本時間（Asia/Tokyo）の暦の読み書き。
 *
 * 時刻は日本時間として扱い、9時間の足し引きを各所に書かない。放送日の区切り（午前5時）など
 * Miruneの決まりは、使う側で持つ。
 *
 * @module
 */
import { TZDate } from '@date-fns/tz';
import { format, startOfDay, startOfHour } from 'date-fns';

/** 日本時間のタイムゾーン名 */
export const JST = 'Asia/Tokyo';

/**
 * getHours()などが日本時間の値を返すDateにする
 *
 * @param at 時刻（Dateまたはエポックミリ秒）
 * @returns 日本時間のTZDate
 */
export const inJst = (at: Date | number): TZDate => new TZDate(at.valueOf(), JST);

/**
 * 日本時間の日付（`2026-11-20`）
 *
 * @param at 時刻（Dateまたはエポックミリ秒）
 * @returns `yyyy-MM-dd`の文字列
 */
export const jstDateKey = (at: Date | number): string => format(inJst(at), 'yyyy-MM-dd');

/**
 * 日本時間の日付と時刻（`2026-11-20 21:05`）
 *
 * @param at 時刻（Dateまたはエポックミリ秒）
 * @returns `yyyy-MM-dd HH:mm`の文字列
 */
export const jstDateTimeText = (at: Date | number): string => format(inJst(at), 'yyyy-MM-dd HH:mm');

/**
 * 日本時間の年月のディレクトリ（`2026/11`）。保存先の下の分け方
 *
 * @param at 時刻（Dateまたはエポックミリ秒）
 * @returns `yyyy/MM`の文字列
 */
export const jstYearMonthPath = (at: Date | number): string => format(inJst(at), 'yyyy/MM');

/**
 * 日本時間の時（0〜23）
 *
 * @param at 時刻（Dateまたはエポックミリ秒）
 * @returns 時（0〜23）
 */
export const jstHourOf = (at: Date | number): number => inJst(at).getHours();

/**
 * 日本時間のその日の0時
 *
 * @param at 時刻（Dateまたはエポックミリ秒）
 * @returns その日の0時のDate
 */
export const startOfJstDay = (at: Date | number): Date => new Date(startOfDay(inJst(at)).getTime());

/**
 * 日本時間のその時の0分
 *
 * @param at 時刻（Dateまたはエポックミリ秒）
 * @returns その時の0分0秒のDate
 */
export const startOfJstHour = (at: Date | number): Date =>
  new Date(startOfHour(inJst(at)).getTime());

/**
 * 日本時間の年月日時分秒から時刻を作る。存在しない日付は繰り上がる
 *
 * @param year 年
 * @param month 月（1〜12）
 * @param day 日
 * @param hour 時（既定は0）
 * @param minute 分（既定は0）
 * @param second 秒（既定は0）
 * @returns 指定の日本時間にあたるDate
 */
export const jstAt = (
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): Date => new Date(new TZDate(year, month - 1, day, hour, minute, second, JST).getTime());

/**
 * 日本時間の`HH:MM`の、いまより後で最初の時刻（いまがちょうどその時刻なら翌日）
 *
 * @param time `HH:MM`の形式の日本時間
 * @param now いまの時刻
 * @returns いまより後で最初の、その時刻のDate
 */
export function nextJstTime(time: string, now: Date): Date {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const at = inJst(now);
  at.setHours(hour, minute, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return new Date(at.getTime());
}
