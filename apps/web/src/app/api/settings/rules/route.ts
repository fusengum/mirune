/**
 * 番組ごとのルールと局の既定の変換の設定。
 *
 * GET・PUT /api/settings/rules。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @module
 */
import { rulesSaveSchema } from '@mirune/shared/domain';
import { json } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { loadRulesSettings, saveRulesSettings } from '../../../../lib/settings-rules';
import { signalReconcile } from '../../../../lib/signals';

export const dynamic = 'force-dynamic';

/**
 * 番組ごとのルールと局の既定の変換の設定を返す。
 *
 * @returns 次の応答。
 * - 200 `loadRulesSettings()`の値
 */
export async function GET(): Promise<Response> {
  return json(200, await loadRulesSettings(getDb()));
}

/**
 * 保存する。表全体を置き換える。検証に通らなければ何も書かない。通れば、まだ始まっていない変換を新しい値で決め直してもらうため、突き合わせのシグナルを出す。
 *
 * @returns 次の応答。
 * - 200 `{ saved: true, requeue: true }`
 * - 400 `{ error: 'invalid', issues }`（issuesは検証のメッセージ）
 * - 400 `{ error, issues }`（保存の決まりに外れる）
 */
export async function PUT(request: Request): Promise<Response> {
  const body = rulesSaveSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return json(400, { error: 'invalid', issues: body.error.issues.map((issue) => issue.message) });
  }
  const result = await saveRulesSettings(getDb(), body.data);
  if (!result.ok) return json(400, { error: result.error, issues: result.issues });
  signalReconcile();
  return json(200, { saved: true, requeue: true });
}
