/**
 * `GET /display/{mode}`。画面の表示（通常・イマーシブ）を切り替えて、ホームへ戻る。
 *
 * 呼び出せる人：ログインのない画面と同じく、LAN・Tailscaleから開ける誰でも。cookieを書くだけでデータには触れない。
 *
 * @see docs/design/immersive-mode.md §3.1
 * @module
 */
import { displayModeCookie, displayModes, parseDisplayMode } from '../../../lib/display-mode';

export const dynamic = 'force-dynamic';

/**
 * 画面の表示（通常／イマーシブ）を切り替えて、ホームへ戻る。`/display/normal`、`/display/immersive`。
 * テレビにつないだPCで、ブックマークから一度で切り替えるための入口。
 * `/display/large`は、ブックマークから開いても404にならないよう、通常の表示にする。
 * 同じ端末のこのブラウザのcookieに書くだけ。
 * 戻り先は相対URL（プロキシの裏では、リクエストのURLのhostが実際の宛先と違うため）
 *
 * @param _request 使用しない
 * @param context ルートのパラメーター（`mode`は`normal`・`immersive`・`large`）
 * @returns 302（Locationは`/`、表示のcookieを設定。`large`は通常の表示にする）、未知の`mode`は404（本文なし）
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ mode: string }> },
): Promise<Response> {
  const { mode } = await params;
  if (mode !== 'large' && !(displayModes as readonly string[]).includes(mode)) {
    return new Response(null, { status: 404 });
  }
  return new Response(null, {
    status: 302,
    headers: { location: '/', 'set-cookie': displayModeCookie(parseDisplayMode(mode)) },
  });
}
