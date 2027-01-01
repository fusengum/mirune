/**
 * GET・POST /api/reservations：予約の一覧と、予約の登録。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（管理者のみの制限はない）。
 *
 * @see docs/design/reservation.md §8.4
 * @module
 */
import { z } from 'zod';
import { getActorId } from '../../../lib/current-user';
import { json } from '../../../lib/api';
import { getDb } from '../../../lib/db';
import { getEnv } from '../../../lib/env';
import { createReservation, listReservations } from '../../../lib/reservations';
import { signalReservationSync } from '../../../lib/signals';

export const dynamic = 'force-dynamic';

/** 予約の要求の本文 */
const bodySchema = z.object({
  programId: z.number().int().positive(),
  keepAfter: z.boolean().optional(),
  /** チューナーが足りない見込みでも予約する（確認のあと） */
  force: z.boolean().optional(),
});

/**
 * 予約の一覧（これからの予約と、最近の結果）
 *
 * @returns 200 予約の一覧
 */
export async function GET(): Promise<Response> {
  return json(200, await listReservations(getDb(), new Date()));
}

/**
 * 予約する。全録している局の番組は全録から残す予約になり、それ以外は予約・視聴用の
 * チューナーで録る。重なってチューナーが足りない見込みなら409 `conflict`（重なる予約つき。`force`で登録できる）。
 * 登録そのものはcoordinatorが行う（シグナルを出す）
 *
 * @param request 要求（本文は`{ programId, keepAfter?, force? }`）
 * @returns 201 `{ id, mode, startAt, conflict }`。400 `{ error: 'bad_request' }`。404 `{ error: 'not_found' }`。
 * 409 `{ error: 'conflict', conflicts }`（重なる予約）、またはそのほかの登録できない理由`{ error }`
 */
export async function POST(request: Request): Promise<Response> {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json(400, { error: 'bad_request' });
  const result = await createReservation(getDb(), parsed.data.programId, {
    createdBy: await getActorId(),
    ...(parsed.data.keepAfter === undefined ? {} : { keepAfter: parsed.data.keepAfter }),
    ...(parsed.data.force === undefined ? {} : { force: parsed.data.force }),
    archiveRoot: getEnv().MIRUNE_ARCHIVE_ROOT,
  });
  switch (result.status) {
    case 'created':
      signalReservationSync();
      return json(201, {
        id: result.id,
        mode: result.mode,
        startAt: result.startAt.toISOString(),
        conflict: result.conflict,
      });
    case 'conflict':
      return json(409, {
        error: 'conflict',
        conflicts: result.conflicts.map((c) => ({
          id: c.id,
          programName: c.programName,
          channelName: c.channelName,
          startAt: c.startAt.toISOString(),
        })),
      });
    case 'not_found':
      return json(404, { error: 'not_found' });
    default:
      return json(409, { error: result.status });
  }
}
