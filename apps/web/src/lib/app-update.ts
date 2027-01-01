/**
 * 新しいバージョンの画面への自動の更新の判定。副作用なし。dbを読み込まない（クライアントの部品から使うため）。
 *
 * PWAは閉じずに裏で残り続けるので、配備のあとも古い画面のscriptのまま動き続ける。サーバーのビルドと比べて、違えば読み込み直す。
 *
 * 画面からの更新の間の読み込み直しの決まりと、進み具合を読む間隔もここに置く。
 *
 * @see docs/design/pwa.md §4.1
 * @see docs/design/release-update.md §7.3
 * @module
 */
import { isWatchPath } from './watch-back-nav';

/** このビルドのマーカー（next.configがビルドのときに埋め込む）。サーバーとクライアントで同じ値になる */
export const APP_BUILD = process.env.NEXT_PUBLIC_MIRUNE_BUILD ?? '';

/** 画面を開いたままのときに、サーバーのビルドを確かめる間隔 */
export const UPDATE_CHECK_MS = 5 * 60_000;

/**
 * サーバーのビルドが、この画面のビルドと違うか判定する。読めなかった（null・空）ときは違うとみなさない
 *
 * @param server サーバーのビルドのマーカー。読めなかったときはnull
 * @param client この画面のビルドのマーカー
 * @returns 違えばtrue
 */
export const isNewBuild = (server: string | null, client: string): boolean =>
  server !== null && server !== '' && client !== '' && server !== client;

/** 画面からの更新の画面。更新の進み具合の部品が、結果を出す前に自分で1回だけ読み込み直す */
export const UPDATE_SETTINGS_PATH = '/settings/update';

/**
 * いま読み込み直してよいか判定する。再生画面では再生を止めないよう、画面を離れるまで待つ。
 * 「Miruneの更新」の画面は、更新の進み具合（`UpdateProgress`）が読み込み直すので、ここでは読み込み直さない
 *
 * @see docs/design/release-update.md §7.3
 * @param pathname 今の画面のパス
 * @returns 読み込み直してよければtrue
 */
export const canReloadNow = (pathname: string): boolean =>
  !isWatchPath(pathname) && pathname !== UPDATE_SETTINGS_PATH;

/** 更新の進み具合を読む間隔（docs/design/release-update.md §7.3） */
export const UPDATE_POLL_MS = 2_000;
/** 接続できない状態がこの時間続いたら、「Miruneに接続できません。」と端末での確認を案内する */
export const UPDATE_UNREACHABLE_MS = 5 * 60_000;
