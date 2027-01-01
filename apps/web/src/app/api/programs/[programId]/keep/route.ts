/**
 * GET・PUT・DELETE /api/programs/{programId}/keep。番組を「残す」状態の読み取りと、
 * 残す・残すのをやめる。
 *
 * 呼び出せる人：GETはユーザーの選択を要しない。PUTと自分の分のDELETEは、標準ユーザーを含む、
 * ユーザーを選択した利用者。`?owner=common`のDELETEは、ユーザーを選択していなくても呼び出せる。
 *
 * @module
 */
import type { NextRequest } from 'next/server';
import { getCurrentUser } from '../../../../../lib/current-user';
import { json, viewerRequired } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import {
  getKeepStatus,
  keepProgram,
  parseProgramId,
  unkeepProgram,
} from '../../../../../lib/keeps';
import { signalReconcile } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ programId: string }>;
}

/**
 * 残しているかと、DR（放送画質）を残す状態・進み具合（0〜100）。画面が進み具合を取り直す
 *
 * @returns 200 `{ kept, broadcastCopy, broadcastCopyPercent }`、400
 *   `{ error: 'bad_request' }`（番組の番号の形が違う）
 */
export async function GET(_request: Request, { params }: Context): Promise<Response> {
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  return json(200, await getKeepStatus(getDb(), programId));
}

/**
 * 残す（自分の持ち主の行を足す）。自分がすでに残していれば何も変えない
 *
 * @returns 200 `{ kept: true, broadcastCopy, drOnly }`（drOnly：変換済みのない番組）、400
 *   `{ error: 'bad_request' }`（番組の番号の形が違う）、401 `{ error: 'viewer_required' }`、404
 *   `{ error: 'not_found' }`、409 `{ error: 'gone' }`（番組はすでに消えている）
 */
export async function PUT(request: Request, { params }: Context): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });

  const result = await keepProgram(getDb(), programId, user);
  if (result.status === 'not_found') return json(404, { error: 'not_found' });
  if (result.status === 'gone') return json(409, { error: 'gone' });
  // 変換がまだなら、保存した番組を最優先にしてもらう
  signalReconcile();
  return json(200, {
    kept: true,
    broadcastCopy: result.broadcastCopy,
    drOnly: result.drOnly,
  });
}

/**
 * 残すのをやめる（自分の持ち主の行を消す。`?owner=common`なら共通の行を消す。共通は誰でも消せる）。
 * 残していなくても成功にする（何度呼んでも同じ）。ほかの人が残していれば、番組は守られたまま
 *
 * @returns 200 `{ kept: false }`、400 `{ error: 'bad_request' }`（番組の番号の形が違う）、401
 *   `{ error: 'viewer_required' }`（`owner=common`でないときのユーザー未選択）
 */
export async function DELETE(request: NextRequest, { params }: Context): Promise<Response> {
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  const common = request.nextUrl.searchParams.get('owner') === 'common';
  const user = common ? null : await getCurrentUser();
  if (!common && user === null) return viewerRequired();

  await unkeepProgram(getDb(), programId, user?.id ?? null);
  // DR（放送画質）を残している最中なら、止めて片付けてもらう（待っているコピーは外す）
  signalReconcile();
  return json(200, { kept: false });
}
