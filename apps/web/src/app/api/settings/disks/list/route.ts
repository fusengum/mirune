/**
 * このマシンのディスクの一覧の依頼。
 *
 * POST /api/settings/disks/list。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/disk-wizard.md §5.2
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { handleDiskList } from '../../../../../lib/disk-requests';

export const dynamic = 'force-dynamic';

/**
 * ディスクの一覧を頼む。guardが取得して実行し、結果は作業（`/api/setup/tasks/{id}`）を読む。
 *
 * @returns 次の応答。
 * - `handleDiskList()`が返す応答（202で作業の番号）
 */
export async function POST(): Promise<Response> {
  return handleDiskList(await getActorId());
}
