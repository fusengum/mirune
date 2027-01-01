/**
 * GET /api/detached-rings：全録から外した局で、再生できる放送画質が残っているものの一覧。
 *
 * 呼び出せる人：管理者のみ（proxy.tsが`/api/detached-rings`以下を管理者に限る）。
 * @module
 */
import { listDetachedRings } from '@mirune/shared/db';
import { json } from '../../../lib/api';
import { getDb } from '../../../lib/db';

export const dynamic = 'force-dynamic';

/**
 * 全録から外した局で、いま再生できる放送画質が残っているものの一覧：局、番組の数、大きさ、
 * 外した時刻、削除する時期（外してから、その局の放送画質の期間が過ぎたとき）。
 *
 * @returns 200 `{ rings: [{ …, detachedAt, expiresAt }] }`（時刻はISO 8601の文字列、不明なら`null`）
 */
export async function GET(): Promise<Response> {
  const rings = await listDetachedRings(getDb());
  return json(200, {
    rings: rings.map((ring) => ({
      ...ring,
      detachedAt: ring.detachedAt?.toISOString() ?? null,
      expiresAt: ring.expiresAt?.toISOString() ?? null,
    })),
  });
}
