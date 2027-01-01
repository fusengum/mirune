/**
 * 上部バーの全録の状態アイコンの更新間隔と、読み直しのイベント名、赤いマークの判定。
 *
 * @module
 */
import type { HomeStatus } from './home-messages';

/** 上部バーの全録のアイコンが状態を読み直す間隔 */
export const STATUS_POLL_MS = 60_000;

/** 「確認しました」を記録できたときにwindowへ送る。全録の状態のアイコンがすぐ読み直す */
export const STATUS_CHANGED_EVENT = 'mirune:status-changed';

/**
 * 赤いマークを出すか。まだ読めていない（null）ときは出さない。知らせ（`notices`）は、更新か復元の失敗のときのみ数える
 *
 * @param status 全録の状態（未取得ならnull）
 * @returns 注意か失敗の知らせが1件以上あれば`true`
 */
export function hasStatusAlert(status: HomeStatus | null): boolean {
  return (
    status !== null &&
    (status.alerts.length > 0 || status.notices.some((notice) => notice.tone === 'danger'))
  );
}

/**
 * 読み直しの結果を取り込む。読めなかった（null）ときは前の状態を保つ
 *
 * @param prev 前の状態
 * @param fetched 読み直した状態（読めなければnull）
 * @returns 採用する状態
 */
export function nextStatus(prev: HomeStatus | null, fetched: HomeStatus | null): HomeStatus | null {
  return fetched ?? prev;
}
