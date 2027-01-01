/**
 * 既存のロゴのデータの読み込み。
 *
 * POST /api/settings/cm-skip/logos/import。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { getActorId } from '../../../../../../lib/current-user';
import { LOGO_FILE_MAX_BYTES } from '@mirune/shared/domain';
import { json } from '../../../../../../lib/api';
import { importLogo, importLogoSchema } from '../../../../../../lib/cm-skip';
import { getDb } from '../../../../../../lib/db';
import { signalCmLogo } from '../../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/** 本文の上限（ファイルの上限に、ほかの欄と区切りの分を加える） */
const BODY_MAX_BYTES = LOGO_FILE_MAX_BYTES + 64 * 1024;

const toInt = (value: FormDataEntryValue | null): number =>
  typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : Number.NaN;

/**
 * 既存のロゴのデータを読み込む。multipart/form-dataでfile（ロゴのデータのファイル）、channelId、recordingId、index（ファイルの中のロゴの順番）を受ける。
 * ファイルを読んでMiruneの形に直し、下書きを作って候補の場面を頼む。元のファイルは保存しない。
 *
 * @see docs/design/cm-detection.md §4.17
 *
 * @returns 次の応答。
 * - 201 `{ id, requested }`（requestedは候補の場面を頼めたか）
 * - 400 `{ error: 'bad_request' }`（fileがない、または項目が不正）
 * - 400 `{ error, reason? }`（ファイルが読めない。errorは`bad_file`・`bad_logo`）
 * - 404 `{ error }`（局や録画がない）
 * - 409 `{ error: 'working_exists' }`（局に作業中のロゴがある）
 * - 413 `{ error: 'bad_file', reason: 'file_too_large' }`
 */
export async function POST(request: Request): Promise<Response> {
  const userId = await getActorId();
  const length = Number(request.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(length) && length > BODY_MAX_BYTES) {
    return json(413, { error: 'bad_file', reason: 'file_too_large' });
  }
  const form = await request.formData().catch(() => null);
  const file = form?.get('file') ?? null;
  if (form === null || !(file instanceof File)) return json(400, { error: 'bad_request' });
  if (file.size > LOGO_FILE_MAX_BYTES) {
    return json(413, { error: 'bad_file', reason: 'file_too_large' });
  }
  const body = importLogoSchema.safeParse({
    channelId: toInt(form.get('channelId')),
    recordingId: toInt(form.get('recordingId')),
    index: toInt(form.get('index')),
  });
  if (!body.success) return json(400, { error: 'bad_request' });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const result = await importLogo(
    getDb(),
    body.data,
    { name: file.name, bytes },
    userId,
    new Date(),
  );
  if (!result.ok) {
    const status =
      result.error === 'working_exists'
        ? 409
        : result.error === 'bad_file' || result.error === 'bad_logo'
          ? 400
          : 404;
    return json(status, {
      error: result.error,
      ...(result.reason === undefined ? {} : { reason: result.reason }),
    });
  }
  let requested = true;
  try {
    await signalCmLogo(result.id, 'frames', 0);
  } catch {
    requested = false;
  }
  return json(201, { id: result.id, requested });
}
