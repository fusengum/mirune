/**
 * PUT・DELETE /api/programs/{programId}/always-reserve。
 * 番組のシリーズの「毎回予約」を付ける・やめる。
 *
 * 呼び出せる人：標準ユーザーを含む、ユーザーを選択した利用者（予約の規則はこのMirune共通。
 * ユーザーを選択していなくても動き、そのとき操作した人は記録しない）。
 *
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { json } from '../../../../../lib/api';
import { getDb } from '../../../../../lib/db';
import { parseProgramId } from '../../../../../lib/keeps';
import { disableSeriesRuleOfProgram, enableSeriesRule } from '../../../../../lib/reservation-rules';
import { signalReservationExpand, signalReservationSync } from '../../../../../lib/signals';

export const dynamic = 'force-dynamic';

interface Context {
  params: Promise<{ programId: string }>;
}

/**
 * 番組のシリーズに「毎回予約」を付ける（規則はこのMirune共通）。付いていれば何も変えない。
 * 保存したら展開を頼む
 *
 * @returns 200 `{ alwaysReserve: true, ruleId, name }`、400
 *   `{ error: 'bad_request' }`（番組の番号の形が違う）、404 `{ error: 'not_found' }`、409
 *   `{ error: 'no_series' }`（番組がシリーズに属さない）、500 `{ error: 'failed' }`
 */
export async function PUT(_request: Request, { params }: Context): Promise<Response> {
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  const result = await enableSeriesRule(getDb(), programId, await getActorId());
  if (result.status === 'not_found') return json(404, { error: 'not_found' });
  if (result.status === 'no_series') return json(409, { error: 'no_series' });
  if (result.status !== 'on') return json(500, { error: 'failed' });
  signalReservationExpand();
  return json(200, { alwaysReserve: true, ruleId: result.ruleId, name: result.name });
}

/**
 * 番組のシリーズの「毎回予約」をやめる（まだ始まっていない予約は取り消す）。付いていなくても成功
 *
 * @returns 200 `{ alwaysReserve: false }`、400 `{ error: 'bad_request' }`（番組の番号の形が違う）、
 *   404 `{ error: 'not_found' }`
 */
export async function DELETE(_request: Request, { params }: Context): Promise<Response> {
  const programId = parseProgramId((await params).programId);
  if (programId === null) return json(400, { error: 'bad_request' });
  const result = await disableSeriesRuleOfProgram(getDb(), programId);
  if (result.status === 'not_found') return json(404, { error: 'not_found' });
  signalReservationSync();
  return json(200, { alwaysReserve: false });
}
