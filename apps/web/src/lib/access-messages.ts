/**
 * アクセスの設定の画面と、LANとTailscale以外から開いたときのエラーのページの文言。
 *
 * 画面の言葉は docs/design/ui-wording.md に従う。
 *
 * @see docs/design/plain-server.md §8.2
 * @module
 */

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * LANとTailscale以外のアドレスから開いたときのページ（421）のHTMLを組む。
 *
 * @param name 画面に表示する、開こうとしたアドレス。HTMLをエスケープして埋め込む
 * @returns ページ全体のHTML文字列
 */
export function hostRefusedPage(name: string): string {
  const shown = escapeHtml(name);
  return [
    '<!doctype html><html lang="ja"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Mirune</title>',
    '<style>body{margin:0;font-family:system-ui,sans-serif;background:#EEF1F5;color:#1A1D23}',
    'main{max-width:560px;margin:15vh auto;padding:24px 16px;line-height:1.7}h1{font-size:20px}</style>',
    '</head><body><main><h1>このアドレスではアクセスできません</h1>',
    `<p>Miruneは、LANとTailscaleからのみアクセスできます。このアドレス（${shown}）ではアクセスできません。</p>`,
    '<p>LANのアドレス（例：http://192.0.2.10:8730/）か、Tailscaleの名前（tailscale serveのアドレス）でアクセスしてください。</p>',
    '</main></body></html>',
  ].join('');
}

export const ACCESS_TITLE = 'アクセス';
export const ACCESS_LEAD =
  '受信コマンドの手入力の設定です。Miruneは、LANとTailscaleからアクセスできます。';
