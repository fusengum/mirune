/**
 * DELETE /api/reservations/rules/{id}：毎回予約の規則を消す。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（管理者のみの制限はない）。
 *
 * @see docs/design/reservation.md §8.4
 * @module
 */
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { deleteRule } from '../../../../../lib/reservation-rules';
import { parseReservationId } from '../../../../../lib/reservations';
import { signalReservationSync } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

/** ルートの引数 */
interface Context {
  params: Promise<{ id: string }>;
}

/**
 * 毎回予約をやめる（規則を消し、まだ始まっていない予約を取り消す。録画中・録画済みは残る）。なくても成功
 *
 * @param _request 要求（使わない）
 * @param context ルートの引数（`params.id`は規則の番号）
 * @returns 200 `{ deleted: true }`。400 `{ error: 'bad_request' }`
 */
export async function DELETE(_request: Request, { params }: Context): Promise<Response> {
  const id = parseReservationId((await params).id);
  if (id === null) return json(400, { error: 'bad_request' });
  await deleteRule(getDb(), id);
  signalReservationSync();
  return json(200, { deleted: true });
}
