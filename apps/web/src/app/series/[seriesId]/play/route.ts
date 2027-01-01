/**
 * `GET /series/{seriesId}/play`。「毎回残すシリーズ」の「続きから見る」を開く回の再生画面へ送る。
 *
 * 呼び出せる人：ユーザーを選択した人（標準ユーザーも）。自分の視聴の記録から回を決める。
 *
 * @see docs/design/series-playthrough.md §4
 * @see docs/design/series-playthrough.md §8.1
 * @module
 */
import { NextResponse } from 'next/server';
import { getCurrentUser } from '../../../../lib/current-user';
import { getDb } from '../../../../lib/db';
import { defaultProgramFilter, positiveInt, programsHref } from '../../../../lib/program-filter';
import { getResumeEpisode } from '../../../../lib/series';

export const dynamic = 'force-dynamic';

/**
 * 「毎回残すシリーズ」の「続きから見る」。ページではなく、開く回の再生画面へ303で送る口。
 * 再生できる回がなければ録画一覧へ送る。
 * Locationはパスのみ（前に置いたプロキシの名前によらない）。
 *
 * @param _request 使用しない
 * @param context ルートのパラメーター（`seriesId`はシリーズの番号）
 * @returns 303（本文なし）。Locationは、ユーザー未選択なら`/viewers?next=…`、続きの回があれば`/watch/{mediaId}?via=series`、なければ録画一覧
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ seriesId: string }> },
): Promise<NextResponse> {
  const { seriesId } = await context.params;
  const id = positiveInt(seriesId);
  const user = await getCurrentUser();
  if (user === null) {
    return new NextResponse(null, {
      status: 303,
      headers: {
        location: `/viewers?next=${encodeURIComponent(`/series/${seriesId}/play`)}`,
        'cache-control': 'no-store',
      },
    });
  }
  const episode =
    id === null ? null : await getResumeEpisode(getDb(), { seriesId: id, userId: user.id });
  const location =
    episode === null
      ? programsHref(defaultProgramFilter())
      : `/watch/${episode.mediaId}?via=series`;
  return new NextResponse(null, {
    status: 303,
    headers: { location, 'cache-control': 'no-store' },
  });
}
