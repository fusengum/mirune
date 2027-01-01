/**
 * 字幕の字体を入れる。
 *
 * POST /api/settings/caption-fonts。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { CAPTION_FONT_FILES_MAX, CAPTION_FONT_FILE_MAX_BYTES } from '@mirune/shared/domain';
import { json } from '../../../../lib/api';
import { installCaptionFonts } from '../../../../lib/caption-fonts';
import { getDb } from '../../../../lib/db';

export const dynamic = 'force-dynamic';

/** 本文の上限（ファイルの上限の合計に、区切りの分を加える） */
const BODY_MAX_BYTES = CAPTION_FONT_FILE_MAX_BYTES * CAPTION_FONT_FILES_MAX + 64 * 1024;

/**
 * 字幕の字体を入れる。multipart/form-dataのfile（最大3つ）から、Windows TV丸ゴシック・太丸ゴシック・ゴシックを取り出して保存する。元のファイルは保存しない。
 *
 * @see docs/design/playback.md §11.7
 *
 * @returns 次の応答。
 * - 200 `{ installed }`（保存した字体）
 * - 400 `{ error: 'bad_request' }`（fileがない、または多すぎる）
 * - 400 `{ error: 'bad_file', reason }`（reasonは`not_font`・`no_match`）
 * - 413 `{ error: 'bad_file', reason: 'too_large' }`（本文またはファイルが大きすぎる）
 */
export async function POST(request: Request): Promise<Response> {
  const length = Number(request.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(length) && length > BODY_MAX_BYTES) {
    return json(413, { error: 'bad_file', reason: 'too_large' });
  }
  const form = await request.formData().catch(() => null);
  const files = (form?.getAll('file') ?? []).filter((f): f is File => f instanceof File);
  if (files.length === 0 || files.length > CAPTION_FONT_FILES_MAX) {
    return json(400, { error: 'bad_request' });
  }
  if (files.some((f) => f.size > CAPTION_FONT_FILE_MAX_BYTES)) {
    return json(413, { error: 'bad_file', reason: 'too_large' });
  }
  const bytes = await Promise.all(files.map(async (f) => new Uint8Array(await f.arrayBuffer())));
  const result = await installCaptionFonts(getDb(), bytes);
  if (!result.ok) {
    return json(result.error === 'too_large' ? 413 : 400, {
      error: 'bad_file',
      reason: result.error,
    });
  }
  return json(200, { installed: result.installed });
}
