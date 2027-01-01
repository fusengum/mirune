/**
 * 全録の状態の画面とホームのバナーの、ドロップとエラーの文言。
 *
 * Discordの通知と同じ言葉・同じ基準（1分あたりの件数）で、どちらが多いかを出し分ける。副作用のない関数のみ。
 * 内部の呼び名（TEI、CCエラー、パケット）と「映像の乱れ」は使わない。
 *
 * @see docs/design/retention.md §3.1
 * @module
 */

import {
  type SignalDaySummary,
  displayText,
  signalAdvice,
  signalCountsText,
  signalSubject,
} from '@mirune/shared/domain';

/** 基準を超えた番組がないときの「受信状態」の表示 */
export const SIGNAL_GOOD_TEXT = '良好';

/**
 * 局ごとの表の「受信状態」の欄。基準を超えた番組がなければ「良好」。
 *
 * @param c 局の今日と7日間のドロップ・エラーの集計。`signalToday`は今日、`signalWeek`は7日間
 * @returns 欄の文
 */
export function signalCellText(c: {
  signalToday: SignalDaySummary | null;
  signalWeek: SignalDaySummary | null;
}): string {
  const lead = c.signalToday ?? c.signalWeek;
  if (lead === null) return SIGNAL_GOOD_TEXT;
  return `${signalSubject(lead.cause)}番組 今日${c.signalToday?.programs ?? 0}本・7日間${c.signalWeek?.programs ?? lead.programs}本`;
}

/**
 * 局ごとの表の「受信状態」の欄の2行目（「良好」の判定には入らない）。
 *
 * @param c スクランブルが残った番組の数。`scrambleToday`は今日、`scrambleWeek`は7日間
 * @returns 欄の文。スクランブルが残った番組がなければnull
 */
export function scrambleCellText(c: {
  scrambleToday: number;
  scrambleWeek: number;
}): string | null {
  if (c.scrambleWeek === 0) return null;
  return `スクランブルが残った番組 今日${c.scrambleToday}本・7日間${c.scrambleWeek}本`;
}

/**
 * 受信状態の欄の全文（スマホの一覧用）。
 *
 * @param c 局の集計。`signalCellText`と`scrambleCellText`の引数を合わせたもの
 * @returns 欄の全文
 */
export function signalCellFullText(
  c: Parameters<typeof signalCellText>[0] & Parameters<typeof scrambleCellText>[0],
): string {
  const scramble = scrambleCellText(c);
  return scramble === null ? signalCellText(c) : `${signalCellText(c)}／${scramble}`;
}

/**
 * 今日、基準を超えた番組がある局の文。ホームのバナーの1行にも使用する。
 *
 * @param channelName 局の名前
 * @param today 今日の集計
 * @returns 文
 */
export function signalAlertText(channelName: string, today: SignalDaySummary): string {
  return `${displayText(channelName)}に今日、${signalSubject(today.cause)}番組が${today.programs}本あります。${signalCountsText(today.tei, today.ccErrors, today.scrambled)}です。`;
}

/**
 * 全録の状態の画面の案内。`signalAlertText`の文に、確認する場所（エラーならアンテナ側、ドロップならネットワークやマシンの負荷）を添える。
 *
 * @param channelName 局の名前
 * @param today 今日の集計
 * @param remote ネットワーク越しのマシンの名前。このマシンのチューナーならnull
 * @returns 案内の文
 */
export function signalNoticeText(
  channelName: string,
  today: SignalDaySummary,
  remote: string | null,
): string {
  return `${signalAlertText(channelName, today)}${signalAdvice(today.cause, remote)}`;
}
