/**
 * パスの判定。保存先やリングのルートの外を指すパスを拒否するときに、webとworkerが同じ決まりで使う。
 *
 * @module
 */
import { isAbsolute, relative, resolve, sep } from 'node:path';

/**
 * pathがrootの下にあるか
 *
 * 文字列の上だけで判定し、実在とシンボリックリンクは確かめない。両方をresolveするので、相対パスは作業ディレクトリから
 * 解き、末尾の`/`や`..`は正規化してから比べる。
 *
 * @param root 基準のディレクトリのパス
 * @param path 判定するパス
 * @param options `allowRoot`がtrueなら、root自身も下にあるものとして扱う
 * @returns rootの下にあればtrue
 */
export function isInsideRoot(root: string, path: string, options: { allowRoot: boolean }): boolean {
  const rel = relative(resolve(root), resolve(path));
  if (rel === '') return options.allowRoot;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
