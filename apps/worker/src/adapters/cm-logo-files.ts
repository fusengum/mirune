/**
 * CMスキップのロゴの画像のディレクトリ（保存先の下の `cm-logos/<局のid>/<ロゴのid>/`）の一覧と削除。
 *
 * 呼び出す外部コマンドはない（ファイルシステムのみ）。消すのは次のものだけ：
 *  - 保存先と`roots`（MIRUNE_ARCHIVE_ROOT）の両方の下の `cm-logos/` の中。局のid・ロゴのidは数字のみ
 *    （`parseCmLogoIdName`）。パスは、数字にした番号とこのファイルの定数からだけ組む
 *  - 中のファイルは、決まった名前（`CM_LOGO_FILE_NAME`）の通常ファイルのみ。シンボリックリンク、ほかの名前のファイル、
 *    ディレクトリは消さず、ロゴのディレクトリも残す（再帰の削除は持たない）
 *  - 経路のどこかがシンボリックリンクで外へ出ているときは、触らずに{@link PathRejected}
 *
 * @see docs/design/cm-detection.md §4.8
 * @module
 */
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { CM_LOGO_DIR, CM_LOGO_FILE_NAME, parseCmLogoIdName } from '@mirune/shared/domain';
import { isInsideRoot } from '@mirune/shared/paths';
import { PathRejected } from './storage';

/** ロゴのディレクトリ`cm-logos/<局のid>/<ロゴのid>/`の指定 */
export interface CmLogoDir {
  /** 局のid（正の整数） */
  channelId: number;
  /** ロゴのid（正の整数） */
  logoId: number;
}

/**
 * 例外が「ファイルがない」（ENOENT）か
 *
 * @param error 捕まえた例外
 * @returns ENOENTなら真
 */
const isNotFound = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';

/**
 * 例外が「ディレクトリが空でない」（ENOTEMPTY、EEXIST）か
 *
 * @param error 捕まえた例外
 * @returns ENOTEMPTYかEEXISTなら真
 */
const isNotEmpty = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error.code === 'ENOTEMPTY' || error.code === 'EEXIST');

/**
 * 保存先の `cm-logos/` の実パスを求める
 *
 * @param storagePath 保存先のディレクトリ（絶対パス）
 * @param roots 保存先が下になければならないルート
 * @returns `cm-logos/`の実パス。なければnull
 * @throws 保存先が`roots`の下になければ、シンボリックリンクで外へ出ていれば、`cm-logos`がシンボリックリンクなら{@link PathRejected}
 */
async function logosRootOf(storagePath: string, roots: readonly string[]): Promise<string | null> {
  if (!isAbsolute(storagePath)) throw new PathRejected('invalid_path', '絶対パスでない');
  const lexical = join(resolve(storagePath), CM_LOGO_DIR);
  for (const root of [resolve(storagePath), ...roots]) {
    if (!isInsideRoot(root, lexical, { allowRoot: false })) {
      throw new PathRejected('invalid_path', '置き場の外を指している');
    }
  }
  let realStorage: string;
  try {
    realStorage = await realpath(storagePath);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  const realLogos = join(realStorage, CM_LOGO_DIR);
  let info;
  try {
    info = await lstat(realLogos);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new PathRejected('invalid_path', `${CM_LOGO_DIR}がディレクトリでない`);
  }
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch (error) {
      if (isNotFound(error)) throw new PathRejected('invalid_path', '置き場がない');
      throw error;
    }
    if (!isInsideRoot(realRoot, realLogos, { allowRoot: false })) {
      throw new PathRejected('invalid_path', '置き場の外を指している');
    }
  }
  return realLogos;
}

/**
 * 数字の名前の実在するディレクトリ（シンボリックリンクは数えない）を集める
 *
 * @param dir 調べるディレクトリ
 * @returns ディレクトリの名前と番号
 */
async function numberedDirs(dir: string): Promise<{ name: string; id: number }[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.flatMap((entry) => {
    const id = entry.isDirectory() ? parseCmLogoIdName(entry.name) : null;
    return id === null ? [] : [{ name: entry.name, id }];
  });
}

/**
 * 保存先の `cm-logos/<局>/<ロゴ>/` を列挙する。数字の名前の実在するディレクトリだけ
 *
 * @param storagePath 保存先のディレクトリ
 * @param roots 保存先が下になければならないルート
 * @returns ロゴのディレクトリの一覧
 * @throws 経路が外へ出ているとき、{@link PathRejected}
 */
export async function listCmLogoDirs(
  storagePath: string,
  roots: readonly string[],
): Promise<CmLogoDir[]> {
  const logosRoot = await logosRootOf(storagePath, roots);
  if (logosRoot === null) return [];
  const found: CmLogoDir[] = [];
  for (const channel of await numberedDirs(logosRoot)) {
    for (const logo of await numberedDirs(join(logosRoot, channel.name))) {
      found.push({ channelId: channel.id, logoId: logo.id });
    }
  }
  return found;
}

/**
 * 1つのロゴのディレクトリを消す
 *
 * @param storagePath 保存先のディレクトリ
 * @param roots 保存先が下になければならないルート
 * @param target 消すロゴのディレクトリ
 * @returns `removed`：消した（空になった局のディレクトリも消す）、`missing`：もうない、
 *   `kept`：決まった名前でないもの・シンボリックリンク・ディレクトリが入っていて、ディレクトリを残した
 * @throws idが正の整数でないとき、経路が外へ出ているとき、{@link PathRejected}
 */
export async function removeCmLogoDir(
  storagePath: string,
  roots: readonly string[],
  target: CmLogoDir,
): Promise<'removed' | 'missing' | 'kept'> {
  if (
    !Number.isSafeInteger(target.channelId) ||
    !Number.isSafeInteger(target.logoId) ||
    target.channelId <= 0 ||
    target.logoId <= 0
  ) {
    throw new PathRejected('invalid_path', '番号が数字のidでない');
  }
  const logosRoot = await logosRootOf(storagePath, roots);
  if (logosRoot === null) return 'missing';
  const channelDir = join(logosRoot, String(target.channelId));
  const dir = join(channelDir, String(target.logoId));
  if (!isInsideRoot(logosRoot, dir, { allowRoot: false }) || dirname(dir) !== channelDir) {
    throw new PathRejected('invalid_path', '置き場の外を指している');
  }
  let info;
  try {
    info = await lstat(dir);
  } catch (error) {
    if (isNotFound(error)) return 'missing';
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new PathRejected('invalid_path', 'ディレクトリでない');
  }
  // 局のディレクトリがシンボリックリンクで外を指していないこと
  if ((await realpath(channelDir)) !== channelDir) {
    throw new PathRejected('invalid_path', '置き場の外を指している');
  }

  let kept = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !CM_LOGO_FILE_NAME.test(entry.name)) {
      kept += 1;
      continue;
    }
    try {
      await unlink(join(dir, entry.name));
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
  if (kept > 0) return 'kept';
  try {
    await rmdir(dir);
  } catch (error) {
    if (isNotFound(error)) return 'missing';
    if (isNotEmpty(error)) return 'kept';
    throw error;
  }
  // 局のディレクトリが空になっていれば消す（残っていても、ほかのロゴのディレクトリがあるだけ）
  try {
    await rmdir(channelDir);
  } catch (error) {
    if (!isNotFound(error) && !isNotEmpty(error)) throw error;
  }
  return 'removed';
}
