/**
 * アドレスの?以降だけを書き換える（画面は動かさない・描き直さない）。ブラウザでのみ呼ぶ。
 *
 * @module
 */

/**
 * アドレスの?以降だけを書き換える（画面は動かさない・描き直さない）。
 *
 * Next.jsは`window.history.replaceState`を差し替えていて、呼ぶとルーターの状態の更新（transition）を起こす。
 * ページ全体の切り替えの動き（ViewTransition）も始まり、続く状態の更新（ロゴを作ったあとの手順の切り替え）が
 * 描画されないまま止まることがあった。アドレスを控えるだけなので、差し替える前の`History`の本物を直接呼ぶ。
 * 戻る・進むの状態（`history.state`）はそのまま引き継ぐ。
 *
 * @param query 新しいクエリ（`?`付き）
 */
export function replaceQuery(query: string): void {
  History.prototype.replaceState.call(window.history, window.history.state, '', query);
}
