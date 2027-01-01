/**
 * テロップの行の、日本の字でない字を日本の字にそろえる。
 *
 * テロップの読み取り（OCR）は、日本の字体のかわりに中国の字体や旧字体で読むことがある（「敗北」→「败北」、「毎週」→「每週」、
 * 「発売」→「発壳」）。そのままでは日本の字で探しても当たらず、画面にも誤った字で出るので、行を書く前にそろえる。
 * 対応表は`telop-char-fold-table.ts`（`scripts/telop-char-fold.py`で作る）。書いてある行は、マイグレーション0077が同じ表でそろえる。
 *
 * @see docs/design/transcript-search.md §8.13
 * @module
 */
import { TELOP_CHAR_FOLD_FROM, TELOP_CHAR_FOLD_TO } from './telop-char-fold-table';

export { TELOP_CHAR_FOLD_FROM, TELOP_CHAR_FOLD_TO };

const TO = Array.from(TELOP_CHAR_FOLD_TO);
const FOLD = new Map(Array.from(TELOP_CHAR_FOLD_FROM, (c, i) => [c, TO[i] ?? c]));

/**
 * テロップの行の文字を、対応表で日本の字にそろえる
 *
 * @param text テロップの行
 * @returns 日本の字でない字を置き換えた文字列
 */
export function foldTelopChars(text: string): string {
  return Array.from(text, (c) => FOLD.get(c) ?? c).join('');
}
