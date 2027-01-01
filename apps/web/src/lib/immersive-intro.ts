/**
 * Miruneの始まりの演出（表示の種類によらず出す）のうち、画面の部品から切り離せる部分。
 *
 * 時間の流れと飛ばす操作は初期設定の演出と共通（`lib/setup-intro.ts`）。ここは、見たことを覚えるcookieと、出さない画面のみ。
 *
 * @see docs/design/immersive-mode.md §3.2
 * @module
 */

/**
 * 一度見たことを覚えるcookie。ブラウザを閉じるまで（期限を付けない）。値は'1'のみ。
 * sessionStorageではなくcookieにして、サーバーが演出を描くかどうかを最初から決める（初期設定の演出と同じ）
 */
export const IMMERSIVE_INTRO_COOKIE = 'mirune_immersive_intro';

/**
 * 演出を出さない画面かを判定する（初期設定は自前の演出を持つ）
 *
 * @param pathname 画面のパス
 * @returns 演出を出さない画面（`/setup`とその下）ならtrue
 */
export function introSkippedOn(pathname: string): boolean {
  return pathname === '/setup' || pathname.startsWith('/setup/');
}

/**
 * ホーム画面に追加したアプリを起動したときのマーカー（マニフェストのstart_urlと長押しのメニューに付ける）。
 * cookieはブラウザを閉じるまで残り、iPhoneは追加のときにSafariのcookieをコピーするので、アプリの起動ごとに演出を出すには
 * 起動を見分ける必要がある。Proxyがこのマーカーを見て、見たことのcookieを消してマーカーのないアドレスへ移す
 */
export const APP_LAUNCH_QUERY = { name: 'launch', value: 'app' } as const;

/**
 * アプリの起動のマーカーを付けたアドレスを作る
 *
 * @param path 起動先のパス（クエリがあってもよい）
 * @returns マーカー（`launch=app`）を付けたパス
 */
export const appLaunchUrl = (path: string): string =>
  `${path}${path.includes('?') ? '&' : '?'}${APP_LAUNCH_QUERY.name}=${APP_LAUNCH_QUERY.value}`;
