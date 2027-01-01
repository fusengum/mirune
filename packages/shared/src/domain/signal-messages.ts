/**
 * ドロップとエラーの言葉。
 *
 * Discordの通知と、全録の状態の画面・ホームのバナーが同じ言葉を使うので、ここに1か所で持つ。
 * 副作用のない関数のみを持つ。内部の呼び名（TEI、CCエラー、パケット）は出さない。
 *
 * @see docs/design/retention.md §3.1
 * @see docs/design/ui-wording.md
 * @module
 */
import type { SignalCause } from './signal-errors';

/**
 * 1分あたりの件数を書く。10未満は小数1桁（「6.6」）、10以上は整数（「104」）にする。
 *
 * @param perMinute 1分あたりの件数
 * @returns 件数の文字列
 */
export function formatPerMinute(perMinute: number): string {
  const rounded = Math.round(perMinute * 10) / 10;
  return rounded < 10 ? rounded.toFixed(1) : String(Math.round(perMinute));
}

/**
 * 原因の見立てを番組にかける言葉（「エラーが多い」「ドロップが多い」）を返す。
 *
 * @param cause 原因の見立て
 * @returns 言葉
 */
export function signalSubject(cause: SignalCause): string {
  return cause === 'reception' ? 'エラーが多い' : 'ドロップが多い';
}

/**
 * 件数の内訳（「エラー5000、ドロップ1800、スクランブル20」）。数は「件」を付けずに数だけ書く（録画機の表示と同じ）。
 * 0の方は書かない。
 *
 * @param tei エラーの数
 * @param ccErrors ドロップの数
 * @param scrambled スクランブルの数
 * @returns 内訳の文字列
 */
export function signalCountsText(tei: number, ccErrors: number, scrambled = 0): string {
  return [
    ...(tei > 0 ? [`エラー${tei}`] : []),
    ...(ccErrors > 0 ? [`ドロップ${ccErrors}`] : []),
    ...(scrambled > 0 ? [`スクランブル${scrambled}`] : []),
  ].join('、');
}

/**
 * 確認する場所。エラーならアンテナ側、ドロップならネットワークやマシンの負荷。
 *
 * @param cause 原因の見立て
 * @param remote その局をネットワーク越しに受信しているときのマシンの呼び名。このマシンのチューナーならnull
 * @returns 確認を促す文
 */
export function signalAdvice(cause: SignalCause, remote: string | null): string {
  if (cause === 'reception') {
    return remote === null
      ? 'アンテナ、分配器、受信の設定を確認してください。'
      : `「${remote}」側のアンテナ、分配器、受信の設定を確認してください。`;
  }
  return remote === null
    ? 'チューナーのあるマシンの負荷が高くなっていないか、確認してください。'
    : `「${remote}」とのネットワークと、そのマシンの負荷を確認してください。`;
}
