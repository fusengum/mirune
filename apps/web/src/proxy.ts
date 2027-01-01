/**
 * すべての要求の前の守り（Next.jsのProxy。Node.jsのランタイム）。
 *
 * 1. LANとTailscale以外から開いた要求を断る（checkAddress）
 * 2. ほかのサイトからの変更を断る（Sec-Fetch-Site、Origin、Referer）
 * 3. このMirune共通の設定を読む・変えるAPIは、管理者だけに通す（標準ユーザーは403）
 * 4. ホーム画面に追加したアプリの起動（`?launch=app`）なら、始まりの演出を見たことを示すCookieを消して、クエリのないアドレスへ移す
 *
 * @see docs/design/plain-server.md §8
 * @see docs/design/users.md §20.3
 * @module
 */
import { type NextRequest, NextResponse } from 'next/server';
import { checkAdmin, isAdminOnlyRequest } from './lib/admin';
import { hostRefusedPage } from './lib/access-messages';
import { checkAddress, isCrossSiteChange } from './lib/request-guard';
import { VIEWER_COOKIE } from './lib/viewer-cookie';
import { APP_LAUNCH_QUERY, IMMERSIVE_INTRO_COOKIE } from './lib/immersive-intro';

/**
 * 1つの要求を守りの順に確かめ、通すか、断るか、移す。
 *
 * @param request 要求
 * @returns 通すなら`NextResponse.next()`。ほかは、421（許可しない宛先の画面）、403（`cross_site`、または管理者でない）、401（`viewer_required`など）、303（アプリの起動のクエリを除いたアドレスへ）
 */
export async function proxy(request: NextRequest): Promise<NextResponse> {
  const verdict = checkAddress(request.headers);
  if (!verdict.ok) {
    return new NextResponse(hostRefusedPage(verdict.name), {
      status: 421,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (isCrossSiteChange(request.method, request.headers)) {
    return NextResponse.json(
      { error: 'cross_site' },
      { status: 403, headers: { 'cache-control': 'no-store' } },
    );
  }
  const { pathname } = request.nextUrl;
  if (isAdminOnlyRequest(pathname)) {
    const verdict = await checkAdmin(request.cookies.get(VIEWER_COOKIE)?.value);
    if (!verdict.ok) {
      return NextResponse.json(
        { error: verdict.error },
        { status: verdict.status, headers: { 'cache-control': 'no-store' } },
      );
    }
  }
  if (
    request.method === 'GET' &&
    request.nextUrl.searchParams.get(APP_LAUNCH_QUERY.name) === APP_LAUNCH_QUERY.value
  ) {
    const target = request.nextUrl.clone();
    target.searchParams.delete(APP_LAUNCH_QUERY.name);
    const response = NextResponse.redirect(target, 303);
    response.cookies.delete(IMMERSIVE_INTRO_COOKIE);
    response.headers.set('cache-control', 'no-store');
    return response;
  }
  return NextResponse.next();
}

/** Proxyを通す要求の範囲（`/_next/static`以外のすべて） */
export const config = {
  // 組み立て済みの静的なファイル（/_next/static）だけは見ない（中身は利用者の情報を含まず、変更もしない）。
  // 画像の最適化（/_next/image）は使わない設定（next.configのimages.unoptimized）にし、守りの対象に含める
  // （APIの画像を、守りを通さずに取り出す道にしないため）
  matcher: ['/((?!_next/static).*)'],
};
