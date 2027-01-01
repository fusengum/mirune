/**
 * 容量（バイト数）を、利用者に見せる文字列にする。
 *
 * @see docs/design/ui-wording.md §1.1
 * @module
 */
const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

// 有効数字3桁（「7.52」「752」「12.3」）。末尾の0は付けず、桁区切りもしない。
// 単位の文字はIntlのunit指定に任せない（byteが「B」にならず、ICUによっても揺れるため）
const NUMBER = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3, useGrouping: false });

/**
 * 容量を文字列にする。
 *
 * 1000を単位の境目にし（GB = 10^9）、整数部が1〜3桁に収まる単位を選び、有効数字3桁まで表示する
 * （「7.52 GB」「752 MB」「1.4 TB」）。
 *
 * @param bytes 容量（バイト）。0や負の値は「0 B」になる
 * @returns 単位付きの文字列
 */
export function formatBytes(bytes: number): string {
  if (!(bytes > 0)) return '0 B';
  let value = bytes;
  let index = 0;
  while (value >= 1000 && index < UNITS.length - 1) {
    value /= 1000;
    index += 1;
  }
  return `${NUMBER.format(value)} ${UNITS[index]}`;
}
