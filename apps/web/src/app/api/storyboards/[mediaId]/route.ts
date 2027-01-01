/**
 * GET /api/storyboards/{mediaId}：ストーリーボードの索引を返す。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（管理者のみの制限はない）。
 * @module
 */
import { readFile } from 'node:fs/promises';
import { storyboardMetaSchema } from '@mirune/shared/playback';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { getEnv } from '../../../../lib/env';
import { getStoryboardMetaFile } from '../../../../lib/storyboard-files';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ mediaId: string }>;
}

/**
 * ストーリーボードの索引（サムネイルの間隔・大きさ・数）。サムネイルがまだない（作成中・作れなかった）、または古い形のときは404
 * （画面は時刻だけを出す）。場所はDBの値だけから作り、保存先の外を指していれば配らない。
 *
 * @param _request 要求（使わない）
 * @param context ルートの引数（`params.mediaId`は実体の番号）
 * @returns 200 索引（5分までキャッシュ可）。404 `{ error: 'not_found' }`
 */
export async function GET(_request: Request, context: Context): Promise<Response> {
  const raw = (await context.params).mediaId;
  if (!/^\d{1,15}$/.test(raw)) return json(404, { error: 'not_found' });

  const file = await getStoryboardMetaFile(getDb(), getEnv().MIRUNE_ARCHIVE_ROOT, Number(raw));
  if (file === null) return json(404, { error: 'not_found' });
  try {
    const meta = storyboardMetaSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    // 作り直す（管理コマンドの--force）ことがあるので、長くは覚えさせない
    return json(200, meta, { 'cache-control': 'private, max-age=300' });
  } catch {
    return json(404, { error: 'not_found' });
  }
}
