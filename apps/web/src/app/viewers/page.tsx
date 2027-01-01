/**
 * `/viewers` 「ユーザーを選択してください」の画面。
 *
 * @see docs/design/users.md §13
 * @module
 */
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { ViewerPicker } from '../../components/viewers/ViewerPicker';
import { safeNextPath } from '../../lib/auth';
import { getDisplayMode } from '../../lib/display-mode-server';
import { VIEWER_PICK_TITLE } from '../../lib/viewer-messages';
import { loadViewers, toViewerInfo } from '../../lib/viewers';

export const metadata: Metadata = { title: VIEWER_PICK_TITLE };
export const dynamic = 'force-dynamic';

/**
 * 選ぶ画面「ユーザーを選択してください」。上のメニューとタブバーは出さない。
 * ユーザーが1人なら選ぶ必要がないので戻り先へ、0人なら最初の人を作る面へ移す
 */
export default async function ViewersPage({
  searchParams,
}: {
  /** URLのクエリ。`next`は選んだあとに移るパス */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const next = safeNextPath(typeof query.next === 'string' ? query.next : null);
  const viewers = await loadViewers();
  if (viewers.length === 0) redirect('/viewers/new');
  // 1人でPINもなければ選ぶ必要がない。PINのある1人（管理者）は、PINを入力する面を出す
  if (viewers.length === 1 && viewers[0]?.pinHash === null) redirect(next);
  const who =
    typeof query.who === 'string' && /^\d{1,15}$/.test(query.who) ? Number(query.who) : null;
  const immersive = (await getDisplayMode()) === 'immersive';
  return (
    <ViewerPicker
      viewers={viewers.map(toViewerInfo)}
      next={next}
      initialPinFor={who}
      immersive={immersive}
    />
  );
}
