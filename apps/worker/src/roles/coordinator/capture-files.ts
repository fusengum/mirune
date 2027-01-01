/**
 * 行のないキャプチャのファイルの片づけ。
 *
 * archiveの`captures/`にあるファイルのうち、`captures`に行がなく、作ってから1時間より古いものを消す。
 * マイグレーション0050が行だけを消したものや、ユーザーを消すときに一緒に消そうとしてstreamerが消せなかったものを拾う。
 * 撮っている途中（ファイルを書いたが行をまだ足していない）のものは、1時間待つので消さない。保存先の外・シンボリックリンク・
 * 名前の形が違うファイルは消さない（`removeFileInside`が断る）。
 *
 * 呼び出す側はhousekeeping（維持の時刻）。触れるのはDBの`captures`とarchiveのファイルシステム。
 *
 * @see docs/design/users.md §12
 * @module
 */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { inArray } from 'drizzle-orm';
import { captures } from '@mirune/shared/db';
import { CAPTURE_DIR, captureFileSchema } from '@mirune/shared/playback';
import { PathRejected, removeFileInside } from '../../adapters/storage';
import type { Deps } from './deps';

/** 作ってからこの時間より新しいファイルは消さない */
export const CAPTURE_FILE_GRACE_MS = 60 * 60 * 1000;

/**
 * 行のないキャプチャのファイルを消す。
 *
 * @param deps - DB、ログ、現在時刻、archiveのルート
 * @returns 消したファイルの数
 * @throws `captures/`の読み取りが`ENOENT`以外で失敗したとき、または`removeFileInside`が{@link PathRejected}以外で失敗したとき、その例外
 */
export async function sweepOrphanCaptureFiles(
  deps: Pick<Deps, 'db' | 'log' | 'now' | 'archiveRoot'>,
): Promise<number> {
  const dir = join(deps.archiveRoot, CAPTURE_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  const cutoff = deps.now().getTime() - CAPTURE_FILE_GRACE_MS;
  const old: string[] = [];
  for (const name of names) {
    if (!captureFileSchema.safeParse(name).success) continue;
    try {
      const info = await lstat(join(dir, name));
      if (info.isFile() && info.mtimeMs < cutoff) old.push(name);
    } catch {
      // 読めないファイルは次の回に任せる
    }
  }
  if (old.length === 0) return 0;
  // 先にファイルを読み、そのあと行を引く（行はファイルを書いたあとに足すので、古いファイルの行は先に足されているはず）
  const alive = new Set(
    (
      await deps.db
        .select({ fileName: captures.fileName })
        .from(captures)
        .where(inArray(captures.fileName, old))
    ).map((row) => row.fileName),
  );
  let removed = 0;
  for (const name of old) {
    if (alive.has(name)) continue;
    try {
      if ((await removeFileInside([dir], join(dir, name))) === 'removed') removed += 1;
    } catch (error) {
      if (!(error instanceof PathRejected)) throw error;
      deps.log.warn({ err: error, file: name }, 'キャプチャの置き場に消せないものがあるので残した');
    }
  }
  if (removed > 0) deps.log.info({ removed }, '行のないキャプチャのファイルを消した');
  return removed;
}
