/**
 * GET /api/programs/{programId}/reservation。番組の予約の状態を返す。
 *
 * 呼び出せる人：ユーザーの選択を要しない（読み取りのみ）。
 *
 * @module
 */
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';
import { getProgramReservationView } from '../../../../../lib/reservations';
import { getEnv } from '../../../../../lib/env';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ programId: string }>;
}

/**
 * 番組の予約の状態（詳細のカード用）。有効な予約がなければcardはnull
 *
 * @returns 200 予約の状態（`card`を含む）、400 `{ error: 'bad_request' }`（番組の番号の形が違う）、
 *   404 `{ error: 'not_found' }`（番組がない）
 */
export async function GET(_request: Request, { params }: Context): Promise<Response> {
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  const view = await getProgramReservationView(
    getDb(),
    programId,
    new Date(),
    getEnv().MIRUNE_ARCHIVE_ROOT,
  );
  if (view === null) return json(404, { error: 'not_found' });
  return json(200, view);
}
