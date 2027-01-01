/**
 * 全録から外した局のDR（放送画質）の案内の文言。
 *
 * 画面の言葉は docs/design/ui-wording.md に従う。
 *
 * @module
 */

import { formatStart } from './format';

/**
 * 再生画面の案内を作る。この局はもう全録していないため、DR（放送画質）は期限まで再生できる（そのあと削除される）。
 * 期限が分からなければ、期限を言わない。
 *
 * @param until DR（放送画質）を再生できる期限。分からなければnull
 * @returns 案内の文
 */
export function describeDetachedUntil(until: Date | null): string | null {
  return until === null
    ? 'この局は全録から外れています。DR（放送画質）は、視聴できる日数を過ぎると削除されます。'
    : `この局は全録から外れています。DR（放送画質）は${formatStart(until)}ごろまで再生できます。`;
}
