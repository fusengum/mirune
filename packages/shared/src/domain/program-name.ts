/**
 * 番組名がない番組の扱い。
 *
 * @module
 */
/**
 * 番組情報に番組名がないときに入れる名前（programs.nameは必須）。
 * サブチャンネルは、主チャンネルと同じ番組を流している間、時刻だけで番組名のない番組情報を出す。
 */
export const UNNAMED_PROGRAM_NAME = '(番組名なし)';

/**
 * 番組名が空、または番組名なしの名前か
 *
 * @param name 番組名
 * @returns 名前がないとみなせばtrue
 */
export function isUnnamedProgram(name: string): boolean {
  const trimmed = name.trim();
  return trimmed === '' || trimmed === UNNAMED_PROGRAM_NAME;
}
