/**
 * GET /api/health：起動の確認。
 *
 * 呼び出せる人：LANとTailscaleから開けるすべての端末（ユーザーの選択は不要）。設定を読めないときでも、proxy.tsはこのパスを通す。
 * @module
 */
import { loadEnv } from '@mirune/shared/env';

export const dynamic = 'force-dynamic';

/**
 * 起動の確認用。環境変数が正しく読めることまでを見る
 *
 * @returns 200 `{ status: 'ok' }`。503 `{ status: 'error' }`（環境変数が読めない）
 */
export function GET() {
  try {
    loadEnv('web');
  } catch {
    return Response.json({ status: 'error' }, { status: 503 });
  }
  return Response.json({ status: 'ok' });
}
