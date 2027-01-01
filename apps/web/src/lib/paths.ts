/**
 * DBに入っていた録画のパスが、保存先のルートの下にあるかの確認。
 *
 * @module
 */
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isInsideRoot as isInside } from '@mirune/shared/paths';

/**
 * DBに入っていたパスがルートのディレクトリ（root）の下にあるか。文字列の上だけで見る
 * （実在とシンボリックリンクの確認は、ファイルを読む側 = streamerが行う）。
 *
 * @param root ルートのディレクトリ
 * @param path 確かめるパス
 * @returns 絶対パスで、rootの下（root自身は除く）ならtrue
 */
export function isInsideRoot(root: string, path: string): boolean {
  if (!isAbsolute(path)) return false;
  return isInside(root, path, { allowRoot: false });
}

/**
 * シンボリックリンクをたどった先もrootの下か確かめる
 *
 * @param root ルートのディレクトリ
 * @param path 確かめるパス
 * @returns たどった先もrootの下ならtrue。ファイルがなければfalse
 */
export async function isInsideRootReal(root: string, path: string): Promise<boolean> {
  if (!isInsideRoot(root, path)) return false;
  try {
    return isInsideRoot(await realpath(root), await realpath(path));
  } catch {
    return false;
  }
}
