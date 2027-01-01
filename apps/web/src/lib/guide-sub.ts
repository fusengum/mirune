/**
 * サブチャンネルを表に出すかの判定。副作用なし。
 *
 * サブチャンネルは、ふだんは主チャンネルと同じ番組を放送している。主チャンネルと違う番組を放送している
 * 時間がその日にあるときだけ、表に出す。
 *
 * @module
 */
import { isUnnamedProgram } from '@mirune/shared/domain';

/** 判定に使う番組の最小の形 */
export interface SubjectProgram {
  /** 番組の開始 */
  startAt: Date;
  /** 番組名 */
  name: string;
}

const key = (program: SubjectProgram): string =>
  `${program.startAt.getTime()}\u0000${program.name.trim()}`;

/**
 * サブチャンネルの番組に、主チャンネルと違うものがあるか。
 *
 * 「同じ番組」は、開始時刻と番組名が同じこと（終わりは次の番組の開始で決まるので見ない）。
 * - サブチャンネルに番組情報がなければfalse
 * - 番組名のない番組（`(番組名なし)`）は主チャンネルと同じ番組とみなす
 * - 主チャンネルの番組情報が取れない（`main`がnull：主チャンネルが表の対象にない）ときは、
 *   比べられないので、サブチャンネルに番組情報があればtrue
 *
 * @param sub サブチャンネルの番組
 * @param main 主チャンネルの番組。主チャンネルが表の対象にないときはnull
 * @returns 主チャンネルと違う番組があれば`true`
 */
export function hasDistinctProgramming(
  sub: readonly SubjectProgram[],
  main: readonly SubjectProgram[] | null,
): boolean {
  // 番組名のない番組は、主チャンネルと同じ番組を流している時間（数えない）
  const named = sub.filter((program) => !isUnnamedProgram(program.name));
  if (named.length === 0) return false;
  if (main === null) return true;
  const same = new Set(main.map(key));
  return named.some((program) => !same.has(key(program)));
}
