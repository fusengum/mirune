/**
 * 画面の表示（通常／イマーシブ）。選んだほうはcookieに覚える（端末ごと・ブラウザごと）。
 *
 * 副作用のない関数だけを置く（`saveDisplayMode`はブラウザでだけ呼ぶ）。
 * サーバーはcookieを読んで`<html data-mode="immersive">`を出し、CSS（tokens.cssと各部品）がその値を見る。
 *
 * @see docs/design/immersive-mode.md §3.1
 * @module
 */

/** 画面の表示 */
export type DisplayMode = 'normal' | 'immersive';

/** 画面の表示を覚えるcookieの名前 */
export const DISPLAY_MODE_COOKIE = 'mirune_display';
/** cookieがないときの画面の表示 */
export const DEFAULT_DISPLAY_MODE: DisplayMode = 'normal';

/** 選べる画面の表示の一覧 */
export const displayModes: readonly DisplayMode[] = ['normal', 'immersive'];

/**
 * イマーシブの表示の名前。名前を変えるときは、この定数だけを変える。
 *
 * @see docs/design/immersive-mode.md §3.1
 * @see docs/design/ui-wording.md §4
 */
export const IMMERSIVE_MODE_LABEL = 'イマーシブ';

/** 設定の選択肢の名前 */
export const displayModeLabels: Record<DisplayMode, string> = {
  normal: '通常',
  immersive: IMMERSIVE_MODE_LABEL,
};

/** 設定の項目名 */
export const DISPLAY_MODE_TITLE = '画面の表示（この端末）';

/** イマーシブの説明 */
export const IMMERSIVE_MODE_NOTE = `${IMMERSIVE_MODE_LABEL}は、画面の連続性と動きを重視した見た目です。ホーム・番組表・録画一覧・番組の詳細の並びが変わります。この端末のこのブラウザにのみ保存されます。`;

/**
 * cookieの値を読む。
 *
 * @param value cookieの値。ないときはundefined
 * @returns 画面の表示。知らない値・なしは通常
 */
export function parseDisplayMode(value: string | undefined): DisplayMode {
  return (displayModes as readonly (string | undefined)[]).includes(value)
    ? (value as DisplayMode)
    : DEFAULT_DISPLAY_MODE;
}

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

/**
 * `document.cookie`やSet-Cookieに使う文字列を作る（このサイト全体、1年）。
 *
 * @param mode 覚える画面の表示
 * @returns cookieの文字列
 */
export function displayModeCookie(mode: DisplayMode): string {
  return `${DISPLAY_MODE_COOKIE}=${mode}; path=/; max-age=${ONE_YEAR_SECONDS}; samesite=lax`;
}

/**
 * ブラウザに選んだ表示を覚えさせる（ブラウザでだけ呼ぶ）。
 *
 * @param mode 覚える画面の表示
 */
export function saveDisplayMode(mode: DisplayMode): void {
  document.cookie = displayModeCookie(mode);
}
