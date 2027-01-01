/**
 * サーバー部品が、cookieから画面の表示を読む。
 *
 * @module
 */
import { cookies } from 'next/headers';
import { DISPLAY_MODE_COOKIE, type DisplayMode, parseDisplayMode } from './display-mode';

/**
 * この要求の画面の表示（cookie）を読む。サーバー部品が、描く部品を選ぶときに使う。
 *
 * @returns 画面の表示。cookieがないか、知らない値なら通常
 */
export async function getDisplayMode(): Promise<DisplayMode> {
  return parseDisplayMode((await cookies()).get(DISPLAY_MODE_COOKIE)?.value);
}
