/**
 * フォーマット済みのディスクのマウントの依頼。
 *
 * POST /api/settings/disks/mount。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/disk-wizard.md §5.4
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { handleDiskMount } from '../../../../../lib/disk-requests';

export const dynamic = 'force-dynamic';

/**
 * フォーマット済みで未使用のファイルシステムを、中身を削除せずにマウントするよう頼む。
 *
 * @returns 次の応答。
 * - `handleDiskMount()`が返す応答（202で作業の番号、400、409）
 */
export async function POST(request: Request): Promise<Response> {
  return handleDiskMount(request, await getActorId());
}
