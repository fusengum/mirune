/**
 * 保存先のファイル操作（空き容量、パスの検証、移動、自動削除用の削除）。
 *
 * 呼び出す外部コマンドはない（ファイルシステムのみ）。保存先の外へ出るパス・シンボリックリンクは拒否する。
 *
 * @module
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, stat, statfs, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isInsideRoot } from '@mirune/shared/paths';

/**
 * 書き込める空き容量（一般ユーザーが使える分）を求める
 *
 * @param path 調べるファイルシステム上のパス
 * @returns 空き容量（バイト）
 */
export async function freeBytes(path: string): Promise<number> {
  const fs = await statfs(path);
  return fs.bavail * fs.bsize;
}

/**
 * 書き込める空き容量と、ファイルシステム全体の大きさを求める
 *
 * @param path 調べるファイルシステム上のパス
 * @returns 空き容量と全体の大きさ（バイト）
 */
export async function fsSpace(path: string): Promise<{ freeBytes: number; totalBytes: number }> {
  const fs = await statfs(path);
  return { freeBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize };
}

/**
 * ディレクトリを（親も含めて）作る。すでにあれば何もしない
 *
 * @param path 作るディレクトリのパス
 */
export async function ensureDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

/**
 * rootの下の相対パスを絶対パスにする
 *
 * @param root 基準のディレクトリ
 * @param relPath rootからの相対パス
 * @returns 絶対パス
 * @throws rootの外に出る指定（`..`、絶対パス）のとき
 */
export function resolveInside(root: string, relPath: string): string {
  if (isAbsolute(relPath)) throw new Error(`相対パスでない: ${relPath}`);
  const full = resolve(root, relPath);
  if (!isInsideRoot(root, full, { allowRoot: false })) {
    throw new Error(`置き場の外を指している: ${relPath}`);
  }
  return full;
}

/** パスの検証で拒否した。`code`で理由を区別する */
export class PathRejected extends Error {
  /**
   * @param code 理由。`invalid_path`は保存先の外・不正なパス、`file_not_found`はファイルがない
   * @param message メッセージ
   */
  constructor(
    readonly code: 'invalid_path' | 'file_not_found',
    message: string,
  ) {
    super(message);
    this.name = 'PathRejected';
  }
}

/**
 * DBに入っていた絶対パスを、rootの下の実在する通常ファイルとして確かめる。
 * 返すのはたどったあとの実パス
 *
 * @param root 基準のディレクトリ
 * @param absPath 確かめる絶対パス
 * @returns シンボリックリンクをたどったあとの実パス
 * @throws 文字列の上で外れていれば、シンボリックリンクをたどった先が外れていても、{@link PathRejected}（`invalid_path`）。
 *   存在しなければ{@link PathRejected}（`file_not_found`。外のパスでは存在の有無を答えない）
 */
export async function resolveExistingFileInside(root: string, absPath: string): Promise<string> {
  if (!isAbsolute(absPath)) throw new PathRejected('invalid_path', '絶対パスでない');
  if (!isInsideRoot(root, absPath, { allowRoot: false })) {
    throw new PathRejected('invalid_path', '置き場の外を指している');
  }
  let real: string;
  try {
    real = await realpath(absPath);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
      throw new PathRejected('file_not_found', 'ファイルがない');
    throw error;
  }
  if (!isInsideRoot(await realpath(root), real, { allowRoot: false })) {
    throw new PathRejected('invalid_path', '置き場の外を指している');
  }
  if (!(await stat(real)).isFile())
    throw new PathRejected('file_not_found', '通常のファイルでない');
  return real;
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
 * DBに入っていた絶対パスのファイルを消す（自動削除用）。消せるのは、`roots`のすべての下にある通常のファイルだけ。
 * - 文字列の上で外れていれば`invalid_path`
 * - 保存先の下のシンボリックリンクを経由して外へ出るもの、ファイル自体がシンボリックリンクのものも`invalid_path`
 *   （リングのような別の領域を指させないため。確かめるのは親ディレクトリの実パス）
 * - すでにファイルがなければ`missing`（成功扱い。やり直しで同じ結果になるように）
 *
 * 通常のファイルでないもの（ディレクトリなど）は消さずに`invalid_path`。
 *
 * @param roots 消せるファイルが下になければならないルート（すべての下にあること）
 * @param absPath 消すファイルの絶対パス
 * @param options `dryRun`が真なら確かめるだけで消さない
 * @returns 消したら`removed`、すでになければ`missing`
 * @throws 上の条件を満たさないとき、{@link PathRejected}（`invalid_path`）
 */
export async function removeFileInside(
  roots: readonly string[],
  absPath: string,
  options: { dryRun?: boolean } = {},
): Promise<'removed' | 'missing'> {
  if (!isAbsolute(absPath)) throw new PathRejected('invalid_path', '絶対パスでない');
  const full = resolve(absPath);
  for (const root of roots) {
    if (!isInsideRoot(root, full, { allowRoot: false })) {
      throw new PathRejected('invalid_path', '置き場の外を指している');
    }
  }

  let info;
  try {
    info = await lstat(full);
  } catch (error) {
    if (isNotFound(error)) return 'missing';
    throw error;
  }
  if (info.isSymbolicLink()) throw new PathRejected('invalid_path', 'シンボリックリンクは消さない');
  if (!info.isFile()) throw new PathRejected('invalid_path', '通常のファイルでない');

  const parent = await realpath(dirname(full));
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch (error) {
      if (isNotFound(error)) throw new PathRejected('invalid_path', '置き場がない');
      throw error;
    }
    if (!isInsideRoot(realRoot, join(parent, basename(full)), { allowRoot: false })) {
      throw new PathRejected('invalid_path', '置き場の外を指している');
    }
  }
  if (options.dryRun === true) return 'removed';
  try {
    await unlink(join(parent, basename(full)));
  } catch (error) {
    if (isNotFound(error)) return 'missing';
    throw error;
  }
  return 'removed';
}

/**
 * 例外が「空き容量がない」（ENOSPC）か
 *
 * @param error 捕まえた例外
 * @returns ENOSPCなら真
 */
export const isEnoSpace = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOSPC';

/** {@link moveFile}の結果 */
export interface MoveResult {
  /** 別のファイルシステムへコピーしたか（同じならrenameで、SHA-256は計算しない） */
  copied: boolean;
  /** コピーしたときのSHA-256（16進）。renameしたときはnull */
  sha256: string | null;
  /** ファイルの大きさ（バイト） */
  sizeBytes: number;
}

/**
 * 変換の結果を保存先へ移す。同じファイルシステムならrename。
 * 違えば`.partial`へコピー → fsync → 大きさの照合 → rename → 元を消す。
 * 途中で落ちても、最終の名前のファイルは完全なものだけになる。
 *
 * @see docs/design/skeleton.md §4.3
 * @param source 移すファイルのパス
 * @param dest 移し先のパス
 * @returns コピーしたか、SHA-256、大きさ
 * @throws コピーの大きさが元と合わないとき、書き込みに失敗したとき
 */
export async function moveFile(source: string, dest: string): Promise<MoveResult> {
  await ensureDir(dirname(dest));
  const size = (await stat(source)).size;
  try {
    await rename(source, dest);
    return { copied: false, sha256: null, sizeBytes: size };
  } catch (error) {
    if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'EXDEV')
      throw error;
  }

  const partial = `${dest}.partial`;
  const hash = createHash('sha256');
  try {
    const input = createReadStream(source);
    input.on('data', (chunk) => {
      hash.update(chunk);
    });
    await pipeline(input, createWriteStream(partial));
    const handle = await open(partial, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const written = (await stat(partial)).size;
    if (written !== size) throw new Error(`コピーの大きさが合わない: ${written} / ${size}`);
    await rename(partial, dest);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  await rm(source, { force: true });
  return { copied: true, sha256: hash.digest('hex'), sizeBytes: size };
}
