/**
 * ストーリーボードの索引・画像を配る場所の決定。
 *
 * 実体のファイルのパスはDBの値だけを使い、隣の索引・画像のパスを作る。archiveの下でなければ配らない
 * （ring上のDRなど、archiveの外はサムネイルがない）。
 *
 * @see docs/design/storyboard.md §5
 * @module
 */
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { type Database, programMedia } from '@mirune/shared/db';
import { storyboardMetaPath, storyboardSheetPath } from '@mirune/shared/playback';
import { isInsideRootReal } from './paths';

/**
 * 実体のファイルのパスを読む
 *
 * @param db DB
 * @param mediaId 実体のid
 * @returns パス。消えた実体・ファイルを持たない実体はnull
 */
async function mediaPathOf(db: Database, mediaId: number): Promise<string | null> {
  const [row] = await db
    .select({ path: programMedia.path })
    .from(programMedia)
    .where(
      and(
        eq(programMedia.id, mediaId),
        isNotNull(programMedia.path),
        isNull(programMedia.deletedAt),
      ),
    );
  return row?.path ?? null;
}

/**
 * 索引（`<実体>.sb.json`）の場所を返す
 *
 * @param db DB
 * @param archiveRoot archiveの保存先のルート
 * @param mediaId 実体（`program_media`）のid
 * @returns 索引のパス。実体がない、またはarchiveの下にないときはnull
 */
export async function getStoryboardMetaFile(
  db: Database,
  archiveRoot: string,
  mediaId: number,
): Promise<string | null> {
  const mediaPath = await mediaPathOf(db, mediaId);
  if (mediaPath === null) return null;
  const file = storyboardMetaPath(mediaPath);
  return (await isInsideRootReal(archiveRoot, file)) ? file : null;
}

/**
 * 画像（`<実体>.sb-<n>.jpg`）の場所を返す
 *
 * @param db DB
 * @param archiveRoot archiveの保存先のルート
 * @param mediaId 実体（`program_media`）のid
 * @param sheet 画像の番号
 * @returns 画像のパス。実体がない、またはarchiveの下にないときはnull
 */
export async function getStoryboardSheetFile(
  db: Database,
  archiveRoot: string,
  mediaId: number,
  sheet: number,
): Promise<string | null> {
  const mediaPath = await mediaPathOf(db, mediaId);
  if (mediaPath === null) return null;
  const file = storyboardSheetPath(mediaPath, sheet);
  return (await isInsideRootReal(archiveRoot, file)) ? file : null;
}
