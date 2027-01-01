/**
 * 小さいかなと大きいかなを同じとみなす対応表。
 *
 * テロップの読み取り（OCR）が小さい字を大きい字で読み誤る（「グッズ」→「グツズ」）ため、
 * テロップの行を探すときだけ使う。NFKCのあとの文字に当てる（半角の「ｯ」はNFKCで「ッ」になる）。
 * 検索のSQL（translate）、テロップの行の索引（マイグレーション0059）、強調の範囲（TS）がこの表を共有する。
 *
 * @see docs/design/transcript-search.md §8.12
 * @module
 */

/** 小さいかな（ひらがな、カタカナの順）。`KANA_FOLD_TO`と同じ順 */
export const KANA_FOLD_FROM = 'ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ';
/** 大きいかな。`KANA_FOLD_FROM`と同じ順 */
export const KANA_FOLD_TO = 'あいうえおつやゆよわかけアイウエオツヤユヨワカケ';

const FOLD = new Map(Array.from(KANA_FOLD_FROM).map((c, i) => [c, Array.from(KANA_FOLD_TO)[i]]));

/**
 * 小さいかなを大きいかなにそろえる
 *
 * @param text そろえる文字列
 * @returns 小さいかなを大きいかなに置き換えた文字列
 */
export function foldKana(text: string): string {
  return Array.from(text, (c) => FOLD.get(c) ?? c).join('');
}

const FOLD_CHARS = new Set([...Array.from(KANA_FOLD_FROM), ...Array.from(KANA_FOLD_TO)]);

/**
 * そろえる対象のかな（小さいかな、または相手の大きいかな）を含むか。含まない語は、そろえた文と元の文で同じ行に当たる
 *
 * @param term 検索語
 * @returns 含めばtrue
 */
export const needsKanaFold = (term: string): boolean =>
  Array.from(term).some((c) => FOLD_CHARS.has(c));
