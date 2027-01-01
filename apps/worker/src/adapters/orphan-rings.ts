/**
 * 全録から外した局のリングの検出・読み取り・削除。
 *
 * mirakc Aのentrypointが、計画から外れた局のファイルを全録のディレクトリの`orphan/`に
 * `<サービス ID>.ts.<UNIX 秒>`などの名前で移している（deploy/mirakc/lib.sh）。
 * ここは、そのセットを見つけ、どの記録が入っているかを読み、期間が過ぎたら削除する。削除は取り消せないので、
 * 消せるのは「orphan/ の下で、時刻のマーカーのついた名前のリングのファイル」のみ（今全録している局の`<ID>.ts`には触れない）。
 * 呼び出す外部コマンドはない（ファイルシステムのみ）。
 *
 * @module
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import { ORPHAN_DIR, parseOrphanName } from '@mirune/shared/domain';
import { PathRejected, removeFileInside } from './storage';

/** 全録から外した局のリングのセット（同じサービスIDと時刻のファイル） */
export interface OrphanSet {
  /** orphan/ ディレクトリ */
  dir: string;
  serviceId: number;
  /** 外した時刻（UNIX秒） */
  stampSec: number;
  /** ts-fileの絶対パス。なければnull */
  tsFile: string | null;
  /** data-fileの絶対パス。なければnull */
  dataFile: string | null;
  /** セットに属するファイルすべて（ts-file、data-file、バックアップ）の絶対パス */
  files: string[];
}

/**
 * 全録のディレクトリの`orphan/`にある、外した局のリングのセットを集める
 *
 * @param storagePath 全録のディレクトリ（storage.path）
 * @returns 外した時刻の古い順のセット。ディレクトリがなければ空
 */
export async function listOrphanSets(storagePath: string): Promise<OrphanSet[]> {
  const dir = join(storagePath, ORPHAN_DIR);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
      return [];
    throw error;
  }
  const sets = new Map<string, OrphanSet>();
  for (const entry of entries) {
    if (!entry.isFile()) continue; // シンボリックリンクやディレクトリは数えない
    const parsed = parseOrphanName(entry.name);
    if (parsed === null) continue;
    const key = `${parsed.serviceId}.${parsed.stampSec}`;
    const set = sets.get(key) ?? {
      dir,
      serviceId: parsed.serviceId,
      stampSec: parsed.stampSec,
      tsFile: null,
      dataFile: null,
      files: [],
    };
    const path = join(dir, entry.name);
    set.files.push(path);
    if (parsed.kind === 'ts') set.tsFile = path;
    if (parsed.kind === 'data') set.dataFile = path;
    sets.set(key, set);
  }
  return [...sets.values()].sort((a, b) => a.stampSec - b.stampSec || a.serviceId - b.serviceId);
}

const recordsSchema = z.object({ records: z.record(z.string(), z.unknown()) });

/**
 * data-fileに入っている記録の番号を読む
 *
 * @param dataFile data-fileのパス
 * @returns 記録の番号。読めない・形が違う・大きすぎればnull
 */
export async function readOrphanRecordIds(dataFile: string): Promise<Set<number> | null> {
  try {
    const size = (await stat(dataFile)).size;
    if (size === 0 || size > 256 * 1024 * 1024) return null;
    const parsed = recordsSchema.parse(JSON.parse(await readFile(dataFile, 'utf8')));
    return new Set(
      Object.keys(parsed.records)
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    );
  } catch {
    return null;
  }
}

/** {@link purgeOrphanSet}の結果 */
export type PurgeFileResult =
  /** 消した。`files`は消したファイルの数 */
  | { kind: 'removed'; files: number }
  | { kind: 'rejected'; message: string }
  | { kind: 'permission'; message: string }
  | { kind: 'failed'; error: unknown };

/**
 * 権限がなくて失敗した例外か
 *
 * @param error 捕まえた例外
 * @returns EACCES、EPERM、EROFSなら真
 */
const isPermissionError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error.code === 'EACCES' || error.code === 'EPERM' || error.code === 'EROFS');

/**
 * 外した局のリングのセットを削除する。消せるのは、次をすべて満たすファイルのみ：
 *  - 親ディレクトリの名前が`orphan`で、ファイル名が時刻のマーカーのついたリングの名前（有効なリングの名前ではない）
 *  - `ringRoot`（全録のルート）と、その`orphan/`の両方の下の通常ファイル（シンボリックリンクで外へ出ない）
 *
 * 先に全ファイルを確かめ、1つでも外れていれば何も消さない。権限がなくて消せないときはpermissionを返す。
 *
 * @param ringRoot 全録のルートのディレクトリ
 * @param set 消すセット（`dir`と`files`）
 * @returns 削除の結果。例外は投げず、`kind`で区別する
 */
export async function purgeOrphanSet(
  ringRoot: string,
  set: Pick<OrphanSet, 'dir' | 'files'>,
): Promise<PurgeFileResult> {
  const roots = [ringRoot, set.dir];
  try {
    for (const file of set.files) {
      if (basename(dirname(file)) !== ORPHAN_DIR || parseOrphanName(basename(file)) === null) {
        throw new PathRejected('invalid_path', `外した局のリングの名前でない: ${basename(file)}`);
      }
      await removeFileInside(roots, file, { dryRun: true });
    }
    // 大きいts-fileから。途中で止まっても、残りは次の実行が同じ判定でやり直す
    const ordered = [...set.files].sort(
      (a, b) => Number(basename(b).includes('.ts.')) - Number(basename(a).includes('.ts.')),
    );
    for (const file of ordered) await removeFileInside(roots, file);
    return { kind: 'removed', files: set.files.length };
  } catch (error) {
    if (error instanceof PathRejected) return { kind: 'rejected', message: error.message };
    if (isPermissionError(error)) {
      return { kind: 'permission', message: '削除する権限がない（orphan/ に書き込めない）' };
    }
    return { kind: 'failed', error };
  }
}
