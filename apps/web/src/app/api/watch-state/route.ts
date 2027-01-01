/**
 * POST /api/watch-state：続きから再生の位置を保存する。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。自分の分のみ。
 * @module
 */
import { getCurrentUser } from '../../../lib/current-user';
import { z } from 'zod';
import { watchEntries } from '@mirune/shared/db';
import { json, viewerRequired } from '../../../lib/api';
import { getDb } from '../../../lib/db';
import { saveWatchPosition } from '../../../lib/watch-states';

export const dynamic = 'force-dynamic';

/** 要求の本文。位置は録画の頭からの秒で、1年より長い値は誤りとして断る */
const bodySchema = z.object({
  mediaId: z.number().int().positive(),
  positionSec: z.number().min(0).max(31_536_000),
  /** 再生の記録用（古い画面は送らないので省く）。playIdは再生画面が1回の再生ごとに作る */
  playId: z.uuid().optional(),
  entry: z.enum(watchEntries).default('other'),
});

/**
 * 続きから再生の位置を保存する（自分の分のみ）。再生画面が間隔をあけて送り、ページを離れるときは
 * `navigator.sendBeacon`で送るのでPOST。見終わったかどうかはサーバーが位置と録画の長さから決める
 *
 * @param request 要求（本文は`{ mediaId, positionSec, playId?, entry? }`）
 * @returns 200 `{ finished: boolean }`。400 `{ error: 'bad_request' }`。
 * 401 `{ error: 'viewer_required' }`。404 `{ error: 'not_found' }`
 */
export async function POST(request: Request): Promise<Response> {
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const result = await saveWatchPosition(
    getDb(),
    user.id,
    body.data.mediaId,
    body.data.positionSec,
    body.data.playId === undefined
      ? undefined
      : { playId: body.data.playId, entry: body.data.entry },
  );
  if (result === 'not_found') return json(404, { error: 'not_found' });
  return json(200, { finished: result === 'finished' });
}
