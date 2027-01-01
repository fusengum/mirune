/**
 * APIの応答を作る共通の関数と、別のサイトからの要求の判定。
 *
 * @module
 */
/**
 * `cache-control: no-store`付きのJSON応答を作る
 *
 * @param status HTTPのステータス
 * @param body 応答の本文（JSONにする値）
 * @param headers 追加の応答ヘッダー
 * @returns JSON応答
 */
export const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });

/**
 * 別のサイトのページからの要求か判定する（`Sec-Fetch-Site`が同じ出どころでもアドレス欄からでもない）。
 * 状態を変える要求はproxy.tsがまとめて断る。GETで重い処理をするもの（ダウンロード）は、別のサイトに埋め込まれないよう、これで断る。
 *
 * @param request 受け取った要求
 * @returns 別のサイトからならtrue
 * @see docs/design/plain-server.md §8.1
 */
export function isCrossSite(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  return site !== null && site !== 'same-origin' && site !== 'none';
}

/**
 * ユーザーを決められない（端末がまだ人を覚えていない）ときの応答（401、`{ error: 'viewer_required' }`）を作る。
 * 画面は「ユーザーを選び直してください。」と出して選ぶ画面へ移す
 *
 * @returns 401の応答
 */
export const viewerRequired = (): Response => json(401, { error: 'viewer_required' });
