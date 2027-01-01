/**
 * `/programs/{id}`を画面の中から開いたときの、番組の詳細の窓の中身（並行ルート`@modal`のインターセプト）。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @module
 */
import { ImmersiveDetail } from '../../../../components/immersive/ImmersiveDetail';
import { loadDetailPage } from '../../../../lib/program-detail-page';

export const dynamic = 'force-dynamic';

/** 画面の中から`/programs/<番号>`へ移動したときの、番組の詳細の窓の中身（app/programs/[id]と同じ読み出し） */
export default async function ProgramDetailModal({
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
  return (
    <ImmersiveDetail data={data} via={via} nav={nav} maintenanceTime={maintenanceTime} inWindow />
  );
}
