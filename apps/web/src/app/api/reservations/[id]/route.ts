/**
 * DELETE /api/reservations/{id}：予約を取り消す。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（管理者のみの制限はない）。
 *
 * @see docs/design/reservation.md §8.4
 * @module
 */
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { cancelReservation, parseReservationId } from '../../../../lib/reservations';
import { signalReservationSync } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ id: string }>;
}

/**
 * 予約を取り消す。録画中なら録画を止め、録れた分は残る。終わった予約は取り消せない
 *
 * @param _request 要求（使わない）
 * @param context ルートの引数（`params.id`は予約の番号）
 * @returns 200 `{ cancelled: true }`。400 `{ error: 'bad_request' }`。
 * 404 `{ error: 'not_found' }`。409 `{ error: 'already_done' }`
 */
export async function DELETE(_request: Request, { params }: Context): Promise<Response> {
  const id = parseReservationId((await params).id);
  if (id === null) return json(400, { error: 'bad_request' });
  const result = await cancelReservation(getDb(), id);
  if (result === 'not_found') return json(404, { error: 'not_found' });
  if (result === 'already_done') return json(409, { error: 'already_done' });
  signalReservationSync();
  return json(200, { cancelled: true });
}
