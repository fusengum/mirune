/**
 * `/viewers/new` 最初のユーザーを作る画面。ユーザーが0人のときだけ開ける。
 *
 * @see docs/design/users.md §5
 * @module
 */
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { FirstViewer } from '../../../components/viewers/FirstViewer';
import { safeNextPath } from '../../../lib/auth';
import { VIEWER_FIRST_TITLE } from '../../../lib/viewer-messages';
import { loadViewers } from '../../../lib/viewers';

export const metadata: Metadata = { title: VIEWER_FIRST_TITLE };
export const dynamic = 'force-dynamic';

/** 最初の人を作る面（ユーザーが0人のときだけ） */
export default async function NewViewerPage({
  searchParams,
}: {
  /** URLのクエリ。`next`は作ったあとに移るパス */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const next = safeNextPath(typeof query.next === 'string' ? query.next : null);
  if ((await loadViewers()).length > 0) redirect(`/viewers?next=${encodeURIComponent(next)}`);
  return <FirstViewer next={next} />;
}
