/**
 * DELETE /api/programs/{programId}/recordings。予約で録った番組を手で削除する。
 *
 * 呼び出せる人：ユーザーの選択を要しない（予約した番組の削除は標準ユーザーも行える）。
 *
 * @module
 */
import { json } from '../../../../../lib/api';
import { judgeDeleteReserved, waitForDeleted } from '../../../../../lib/delete-reserved';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';
import { signalDeleteReserved } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ programId: string }>;
}

/**
 * 予約で録った番組を手で削除する（DR（放送画質）も変換済みもまとめて。取り消せない）。
 * 全録の番組は消せない（自動削除のみ）。録画中は消せない（予約を取り消してから）。
 * 変換の途中は取り消してから消す。残している番組も消し、残すのもやめる。
 * 削除はcoordinatorが行い（既存の自動削除と同じ安全策）、ここは判定して依頼を積み、
 * 終わるのを短く待つ
 *
 * @returns 200 `{ deleted: true }`（消えた）、202 `{ deleted: false }`（受け付けたが、
 *   まだ終わっていない）、400 `{ error: 'bad_request' }`（番組の番号の形が違う）、404
 *   `{ error: 'not_found' }`（消せる実体がない）、409 `{ error: 'not_reserved' }`（全録の番組）、
 *   409 `{ error: 'recording' }`（録画中）、502 `{ error: 'unavailable' }`（削除の依頼を積めない）
 */
export async function DELETE(_request: Request, { params }: Context): Promise<Response> {
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });

  const db = getDb();
  const verdict = await judgeDeleteReserved(db, programId);
  switch (verdict.kind) {
    case 'none':
      return json(404, { error: 'not_found' });
    case 'not_reserved':
      return json(409, { error: 'not_reserved' });
    case 'recording':
      return json(409, { error: 'recording' });
    case 'ok':
      break;
  }
  try {
    await signalDeleteReserved(programId);
  } catch {
    return json(502, { error: 'unavailable' });
  }
  const done = await waitForDeleted(db, programId);
  return done ? json(200, { deleted: true }) : json(202, { deleted: false });
}
