/**
 * webの環境変数。
 *
 * @module
 */
import { type WebEnv, loadEnv } from '@mirune/shared/env';

let cached: WebEnv | undefined;

/**
 * 環境変数を返す。最初に使うときに読む（ビルド中のページ収集では読まない）。
 *
 * @returns web用の環境変数
 */
export function getEnv(): WebEnv {
  cached ??= loadEnv('web');
  return cached;
}
