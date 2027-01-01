/**
 * 画面から追加したディスクの、保存先の確認の依頼。
 *
 * POST /api/settings/disks/register。呼び出せるのは管理者のみ（`proxy.ts`が`/api/settings/`配下の要求を標準ユーザーに403で返す）。
 *
 * @see docs/design/disk-wizard.md §5.5
 * @module
 */
import { getActorId } from '../../../../../lib/current-user';
import { handleDiskRegister } from '../../../../../lib/disk-requests';

export const dynamic = 'force-dynamic';

/**
 * 終わったフォーマット・マウントの作業の結果のパスで、保存先の確認を頼む。
 *
 * @returns 次の応答。
 * - `handleDiskRegister()`が返す応答（202で確認の作業の番号・種類・パス、400、404、502）
 */
export async function POST(request: Request): Promise<Response> {
  return handleDiskRegister(request, await getActorId());
}
