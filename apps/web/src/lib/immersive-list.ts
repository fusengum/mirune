/**
 * イマーシブの録画一覧と検索の入口の、画面に渡す形の決まり。副作用なし。
 *
 * @see docs/design/immersive-mode.md §3.7
 * @module
 */
import { displayText } from '@mirune/shared/domain';
import { formatStart } from './format';

/**
 * 検索の入口の欄から決定したときの行き先を作る
 *
 * @param raw 欄に入力された文字列
 * @returns 検索の画面のパス。空白のみなら検索条件を指定する画面（`/search`）
 */
export function immersiveSearchHref(raw: string): string {
  const q = raw.trim();
  return q === '' ? '/search' : `/search?${new URLSearchParams({ q }).toString()}`;
}

/**
 * ボタンの下に状態の文を出すかを判定する。DR（放送画質）のコピーが途中か失敗のときに出す。
 * そのほかは丸いボタンの色と文字が状態を示す
 *
 * @param copy DR（放送画質）のコピーの状態
 * @returns 状態の文を出すならtrue
 */
export const showsKeepStatus = (copy: unknown): boolean =>
  copy === 'pending' || copy === 'copying' || copy === 'failed' || copy === 'missed';

/**
 * 録画一覧の行の2行目（局と放送の日時。通常の行は日時が先）を作る
 *
 * @param channelName 局名
 * @param startAt 放送の開始日時
 * @returns 局名と日時を全角の空白で区切った文
 */
export const immersiveRowWhen = (channelName: string, startAt: Date): string =>
  `${displayText(channelName)}\u3000${formatStart(startAt)}`;
