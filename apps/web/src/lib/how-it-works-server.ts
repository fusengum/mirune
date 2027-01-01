/**
 * 「全録のしくみ」の図に入れる日数を、DBから読む。
 *
 * 呼び出すのは、図を出す設定の画面のサーバー側。channelsテーブルを読むのみで、書き込みはしない。
 *
 * @see docs/design/settings-rethink.md §2
 * @module
 */
import { eq } from 'drizzle-orm';
import { type Database, channels } from '@mirune/shared/db';
import type { FigureChannel } from './how-it-works';

/**
 * 「全録のしくみ」の図に入れる日数の元を読む。全録している局の、DR（放送画質）を残す期間と、変換済みを残す期間
 *
 * @param db DB接続
 * @returns 全録している局ごとの日数。全録している局がなければ空
 */
export async function loadFigureChannels(db: Database): Promise<FigureChannel[]> {
  const rows = await db
    .select({ ringDays: channels.ringDays, retentionDays: channels.retentionDays })
    .from(channels)
    .where(eq(channels.timeshiftEnabled, true));
  return rows.map((row) => ({ ringDays: Number(row.ringDays), retentionDays: row.retentionDays }));
}
