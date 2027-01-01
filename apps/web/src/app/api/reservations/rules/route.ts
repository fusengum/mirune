/**
 * GET・POST /api/reservations/rules：毎回予約の規則の一覧と、キーワードの規則の作成。
 *
 * 呼び出せる人：ユーザーの選択は不要で、管理者・標準ユーザーとも呼べる（管理者のみの制限はない）。
 *
 * @see docs/design/reservation.md §8.4
 * @module
 */
import { z } from 'zod';
import { getActorId } from '../../../../lib/current-user';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { createKeywordRule, listRules } from '../../../../lib/reservation-rules';
import { signalReservationExpand } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

/** 規則の作成の要求の本文 */
const bodySchema = z.object({
  keyword: z.string().min(1).max(200),
  channelId: z.number().int().positive().nullable().optional(),
  genreLv1: z.number().int().min(0).max(15).nullable().optional(),
});

/**
 * 毎回予約の規則の一覧
 *
 * @returns 200 規則の一覧
 */
export async function GET(): Promise<Response> {
  return json(200, await listRules(getDb()));
}

/**
 * キーワードの規則を作る（検索の「この条件で毎回予約」）。同じ条件の規則があればそれを返す。保存したら展開を頼む
 *
 * @param request 要求（本文は`{ keyword, channelId?, genreLv1? }`）
 * @returns 201 `{ ruleId }`（作成した）。200 `{ ruleId }`（同じ条件の規則がある）。
 * 400 `{ error: 'bad_request' }`。409 `{ error: 'empty' }`（条件が空）
 */
export async function POST(request: Request): Promise<Response> {
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json(400, { error: 'bad_request' });
  const result = await createKeywordRule(
    getDb(),
    {
      keyword: parsed.data.keyword,
      channelId: parsed.data.channelId ?? null,
      genreLv1: parsed.data.genreLv1 ?? null,
    },
    await getActorId(),
  );
  if (result.status === 'empty') return json(409, { error: 'empty' });
  signalReservationExpand();
  return json(result.status === 'created' ? 201 : 200, { ruleId: result.ruleId });
}
