/**
 * 実際に変換した番組の大きさから、局×画質ごとのGB/時を求める（見積もりの実測値）。
 *
 * 直近30日の変換済み（`ready`）の大きさの合計 ÷ 長さの合計。1時間に満たない組は使わず、既定値に任せる。
 *
 * @module
 */
import { and, eq, gte, isNotNull, isNull, sql } from 'drizzle-orm';
import { type Database, channels, programMedia, recordings } from '@mirune/shared/db';
import { type ConvertedRates, measuredConvertedRate } from '@mirune/shared/domain';

/** 実測に使う期間（日） */
const WINDOW_DAYS = 30;

/**
 * 局ごと・画質ごとの、変換済みの実測のGB/時を読む
 *
 * @param db DBの接続
 * @param now 今の時刻（実測の期間の終わり）
 * @returns 局のIDから、画質ごとの実測値への対応
 */
export async function loadConvertedRates(
  db: Database,
  now: Date = new Date(),
): Promise<Map<number, ConvertedRates>> {
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);
  const rows = await db
    .select({
      channelId: channels.id,
      quality: programMedia.quality,
      sizeBytes: sql<string>`coalesce(sum(${programMedia.sizeBytes}), 0)::text`,
      durationMs: sql<string>`coalesce(sum(${programMedia.durationMs}), 0)::text`,
    })
    .from(programMedia)
    .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
    .innerJoin(
      channels,
      eq(
        channels.mirakcServiceId,
        sql`cast(substring(${recordings.mirakcRecorder} from '^ch_([0-9]+)$') as bigint)`,
      ),
    )
    .where(
      and(
        eq(programMedia.kind, 'converted'),
        eq(programMedia.status, 'ready'),
        isNull(programMedia.deletedAt),
        isNotNull(programMedia.quality),
        gte(programMedia.recordedTo, since),
      ),
    )
    .groupBy(channels.id, programMedia.quality);
  const result = new Map<number, ConvertedRates>();
  for (const row of rows) {
    if (row.quality === null) continue;
    const rate = measuredConvertedRate([
      { sizeBytes: Number(row.sizeBytes), durationMs: Number(row.durationMs) },
    ]);
    if (rate === null) continue;
    const entry = result.get(row.channelId) ?? {};
    entry[row.quality] = rate;
    result.set(row.channelId, entry);
  }
  return result;
}
