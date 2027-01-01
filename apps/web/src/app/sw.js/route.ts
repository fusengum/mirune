/**
 * `GET /sw.js`。Service Workerのスクリプト。
 *
 * 呼び出せる人：LAN・Tailscaleから開ける誰でも。利用者の情報は含まない。
 *
 * @module
 */
import { SERVICE_WORKER_SOURCE } from '../../lib/service-worker';

/** Service Workerのスクリプト。利用者の情報は含まないので、ログインの確認はしない */
export const dynamic = 'force-static';

/**
 * Service Workerのスクリプトを返す。
 *
 * @returns 200（`text/javascript`のスクリプト。`cache-control: no-cache`、`service-worker-allowed: /`）
 */
export function GET(): Response {
  return new Response(SERVICE_WORKER_SOURCE, {
    headers: {
      'content-type': 'text/javascript; charset=utf-8',
      // 更新の確認のたびにサーバーから取り直させる
      'cache-control': 'no-cache',
      'service-worker-allowed': '/',
    },
  });
}
