/**
 * 空のディスクのフォーマットとマウントの依頼。
 *
 * POST /api/settings/disks/format。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/disk-wizard.md §5.3
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { handleDiskFormat } from '../../../../../lib/disk-requests';

export const dynamic = 'force-dynamic';

/**
 * 空のディスクのフォーマットとマウントを頼む。guardが直前に空であることと機種名を確かめ直す。
 *
 * @returns 次の応答。
 * - `handleDiskFormat()`が返す応答（202で作業の番号、400、409）
 */
export async function POST(request: Request): Promise<Response> {
  return handleDiskFormat(request, await getActorId());
}
