/**
 * `/captures` キャプチャの画面。自分が撮った場面を日付ごとに並べ、ページ送りで表示する。
 *
 * @module
 */
import type { Metadata } from 'next';
import { AppShell } from '../../components/AppShell';
import { EmptyState } from '../../components/EmptyState';
import { Pager } from '../../components/Pager';
import {
  CAPTURES_LEAD,
  CAPTURES_TITLE,
  CAPTURES_EMPTY,
  captureAiredLabel,
  groupByCaptureDay,
  sceneTimeLabel,
} from '../../lib/capture-messages';
import { CAPTURES_PER_PAGE, listCaptures } from '../../lib/captures';
import { getDb } from '../../lib/db';
import { requireViewer } from '../../lib/current-user';
import { requireSetupDone } from '../../lib/setup-state';
import { CaptureGallery, type CaptureView } from './CaptureGallery';
import styles from './page.module.css';

export const metadata: Metadata = { title: CAPTURES_TITLE };
export const dynamic = 'force-dynamic';

/** キャプチャの一覧のページ。ユーザーごとに分かれる */
export default async function CapturesPage({
  searchParams,
}: {
  /** URLのクエリ。`page`は表示するページの番号 */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSetupDone();
  const user = await requireViewer('/captures');
  const query = await searchParams;
  const raw = Array.isArray(query.page) ? query.page[0] : query.page;
  const page = Math.max(1, Number.parseInt(raw ?? '1', 10) || 1);
  const { items, total } = await listCaptures(getDb(), page, user.id);
  const pageCount = Math.max(1, Math.ceil(total / CAPTURES_PER_PAGE));

  const groups = groupByCaptureDay(items).map((group) => ({
    key: group.key,
    label: group.label,
    items: group.items.map((item): CaptureView => ({
      id: item.id,
      title: item.title,
      aired: captureAiredLabel(item.channelName, item.programStartAt),
      scene: sceneTimeLabel(item.lineSec),
      lineSec: item.lineSec,
      withCaptions: item.withCaptions,
      playMediaId: item.playMediaId,
    })),
  }));

  return (
    <AppShell active="captures">
      <div className={styles.page}>
        <div>
          <h1 className={styles.heading}>{CAPTURES_TITLE}</h1>
          <p className={styles.lead}>{CAPTURES_LEAD}</p>
        </div>
        {total === 0 ? (
          <EmptyState>{CAPTURES_EMPTY}</EmptyState>
        ) : (
          <CaptureGallery groups={groups} />
        )}
        <Pager
          page={page}
          pageCount={pageCount}
          hrefFor={(p) => (p <= 1 ? '/captures' : `/captures?page=${p}`)}
        />
      </div>
    </AppShell>
  );
}
