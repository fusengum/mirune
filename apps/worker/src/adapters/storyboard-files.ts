/**
 * 実体（変換済み／コピーしたDR）の隣のストーリーボード（索引と画像）のファイルの一覧と削除。
 *
 * 実体を消すときに一緒に消す。保存先の外・シンボリックリンクは、実体と同じ決まり（{@link removeFileInside}）で拒む。
 * 呼び出す外部コマンドはない（ファイルシステムのみ）。
 *
 * @see docs/design/storyboard.md §4
 * @module
 */
import { readdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { isStoryboardFileName } from '@mirune/shared/playback';
import { removeFileInside } from './storage';

/**
 * 実体の隣にあるストーリーボードのファイルを列挙する
 *
 * @param mediaPath 実体のファイルのパス
 * @returns ストーリーボードのファイル（絶対パス）。ディレクトリがなければ空
 */
export async function listStoryboardFiles(mediaPath: string): Promise<string[]> {
  const dir = dirname(mediaPath);
  const names = await readdir(dir).catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return [] as string[];
    }
    throw error;
  });
  return names
    .filter((name) => isStoryboardFileName(basename(mediaPath), name))
    .map((name) => `${dir}/${name}`);
}

/**
 * 実体のストーリーボードを消す。`dryRun`なら保存先の確かめだけをする（実体の削除が、先に全部の場所を確かめるため）
 *
 * @param roots 削除を許す保存先のルート
 * @param mediaPath 実体のファイルのパス
 * @param options `dryRun`が真なら確かめるだけで消さない
 * @returns 対象のファイルの数
 */
export async function removeStoryboardFiles(
  roots: readonly string[],
  mediaPath: string,
  options: { dryRun?: boolean } = {},
): Promise<number> {
  const files = await listStoryboardFiles(mediaPath);
  for (const file of files) await removeFileInside(roots, file, options);
  return files.length;
}
