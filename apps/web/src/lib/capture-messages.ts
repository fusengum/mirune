/**
 * キャプチャの画面の文言と、副作用のない整形。画面の言葉はここにまとめる。
 *
 * @see docs/design/capture.md §7.2
 * @module
 */

import { formatMonthDay, formatStart } from './format';
import { jstDateKey } from '@mirune/shared/domain';

export const CAPTURES_TITLE = 'キャプチャ';
export const CAPTURES_LEAD = '再生画面でキャプチャした場面の一覧です。録画が削除されても残ります。';
export const CAPTURES_EMPTY =
  'キャプチャはまだありません。再生画面の操作部のカメラのボタンで、場面をキャプチャできます。';
export const CAPTURE_CAPTIONS_BADGE = '字幕あり';
export const CAPTURE_PLAY = 'この場面から再生';
export const CAPTURE_GONE = '録画は削除されました。';
export const CAPTURE_DOWNLOAD = 'ダウンロード';
export const CAPTURE_DELETE = '削除';
export const CAPTURE_CLOSE = '閉じる';
export const CAPTURE_PREV = '前のキャプチャ';
export const CAPTURE_NEXT = '次のキャプチャ';
export const CAPTURE_DELETE_CONFIRM_TITLE = 'このキャプチャを削除しますか？';
export const CAPTURE_DELETE_CONFIRM = '削除する';
export const CAPTURE_DELETE_CANCEL = 'やめる';
export const CAPTURE_DELETE_FAILED = '削除できませんでした。もう一度お試しください。';

/** 日本時間の暦の日（`YYYY-MM-DD`）。日ごとに区切るキー。 */
export const captureDayKey = jstDateKey;

/**
 * 日ごとの区切りの見出し（`11/15（日）`）を作る。
 *
 * @param date キャプチャを撮った日時
 * @returns 見出しの文字列
 */
export function captureDayLabel(date: Date): string {
  return formatMonthDay(date);
}

/**
 * 場面の時刻を作る。1時間を超えれば時を含める（`12:05`、`1:02:05`）。
 *
 * @param lineSec 録画の頭からの秒数（小数は切り捨て。負の値は0）
 * @returns 時刻の文字列
 */
export function sceneTimeLabel(lineSec: number): string {
  const total = Math.max(0, Math.floor(lineSec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/**
 * 局名と放送日時を1行にする（`NHK総合 11/14（土）21:00`）。
 *
 * @param channelName 局名
 * @param programStartAt 番組の開始日時
 * @returns 1行の文字列
 */
export function captureAiredLabel(channelName: string, programStartAt: Date): string {
  return `${channelName} ${formatStart(programStartAt)}`;
}

/**
 * 「この場面から再生」の行き先を作る。
 *
 * @param playMediaId 再生する映像のID
 * @param lineSec 録画の頭からの秒数（小数は切り捨て）
 * @returns 再生画面のパス（`t`は秒、`from`は戻り先）
 */
export function capturePlayHref(playMediaId: number, lineSec: number): string {
  return `/watch/${playMediaId}?t=${Math.floor(lineSec)}&from=captures`;
}

/**
 * 新しい順に並んだ列を、撮った日（日本時間）ごとに区切る。並びは保つ。
 *
 * @param items 撮った日時（`createdAt`）を持つ、新しい順の要素
 * @returns 日のキー、見出し、その日の要素の組の配列
 */
export function groupByCaptureDay<T extends { createdAt: Date }>(
  items: readonly T[],
): { key: string; label: string; items: T[] }[] {
  const groups: { key: string; label: string; items: T[] }[] = [];
  for (const item of items) {
    const key = captureDayKey(item.createdAt);
    const last = groups[groups.length - 1];
    if (last?.key === key) last.items.push(item);
    else groups.push({ key, label: captureDayLabel(item.createdAt), items: [item] });
  }
  return groups;
}
