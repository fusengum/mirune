/**
 * 番組の詳細（`/programs/<番号>`）を表示するための読み出し。
 *
 * @see docs/design/immersive-mode.md §3.6
 * @module
 */
import { notFound } from 'next/navigation';
import { requireViewer } from './current-user';
import { getDb } from './db';
import {
  type DetailNav,
  type DetailVia,
  detailNavActive,
  parseDetailNav,
  parseDetailVia,
} from './immersive-detail';
import { getMaintenanceTime, parseProgramId } from './keeps';
import { loadProgramDetail, type ProgramDetailData } from './program-detail';
import { requireSetupDone } from './setup-state';

/**
 * 番組の詳細（`/programs/<番号>`）の読み出し。1枚の画面（app/programs/[id]）と、
 * 画面の上に重なる窓（app/@modal/(.)programs/[id]）で同じものを使う。番組がなければ404
 *
 * @param rawId URLの番組の番号（文字列）
 * @param searchParams URLのクエリ（どこから開いたか`via`、前後の移動`nav`）
 * @returns 番組の詳細、どこから開いたか、前後の移動、メンテナンスの時刻
 */
export async function loadDetailPage(
  rawId: string,
  searchParams: Promise<{ via?: string | string[]; nav?: string | string[] }>,
): Promise<{ data: ProgramDetailData; via: DetailVia; nav: DetailNav; maintenanceTime: string }> {
  await requireSetupDone();
  const user = await requireViewer(`/programs/${rawId}`);
  const programId = parseProgramId(rawId);
  if (programId === null) notFound();

  const db = getDb();
  const [data, maintenanceTime, query] = await Promise.all([
    loadProgramDetail(db, user.id, programId, new Date()),
    getMaintenanceTime(db),
    searchParams,
  ]);
  if (data === null) notFound();
  const via = parseDetailVia(query.via);
  return { data, via, nav: detailNavActive(via, parseDetailNav(query.nav)), maintenanceTime };
}
