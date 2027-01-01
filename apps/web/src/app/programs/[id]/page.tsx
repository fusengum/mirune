/**
 * `/programs/{id}` 番組の詳細の画面（イマーシブ）。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @module
 */
import type { Metadata } from 'next';
import { AppShell } from '../../../components/AppShell';
import { DetailFrame } from '../../../components/immersive/DetailFrame';
import { ImmersiveDetail } from '../../../components/immersive/ImmersiveDetail';
import { thumbnailUrl } from '../../../components/Thumbnail';
import { summarizeRow } from '../../../lib/program-row';
import { loadDetailPage } from '../../../lib/program-detail-page';

export const metadata: Metadata = { title: '番組の詳細' };
export const dynamic = 'force-dynamic';

/**
 * 番組の詳細（イマーシブ）の1枚の画面。アドレスを直接開いた・再読み込みしたときに出る。
 * 画面の中から開いたときは、開いていた画面の上に重なる窓（app/@modal/(.)programs/[id]）で出す。
 * `via`は来た画面（上のメニューの強調と、再生の記録の入口）
 */
export default async function ProgramDetailPage({
  params,
  searchParams,
}: {
  /** ルートの`[id]`（番組の番号） */
  params: Promise<{ id: string }>;
  /** URLのクエリ。どこから開いたか`via`、前後の移動`nav` */
  searchParams: Promise<{ via?: string | string[]; nav?: string | string[] }>;
}) {
  const { id } = await params;
  const { data, via, nav, maintenanceTime } = await loadDetailPage(id, searchParams);
  // 1枚の画面は下に開いていた画面がないので、番組の絵をぼかして後ろに敷く
  const art = summarizeRow(data.item).target;
  return (
    <AppShell active={nav}>
      <DetailFrame backdrop={art?.hasThumbnail === true ? thumbnailUrl(art.mediaId) : null}>
        <ImmersiveDetail data={data} via={via} nav={nav} maintenanceTime={maintenanceTime} />
      </DetailFrame>
    </AppShell>
  );
}
