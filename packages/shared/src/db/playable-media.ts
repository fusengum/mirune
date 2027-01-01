/**
 * 再生できる実体（変換済み、またはDRで再生できるもの）を選ぶSQLの断片。
 *
 * @module
 */
import { type SQL, sql } from 'drizzle-orm';
import { PLAYABLE_BROADCAST_STATUSES } from '../domain/playable-media';

/** `status in (...)`に入れる、DRで再生できる状態の並び（定数なのでSQLの文字列にそのまま書く） */
export const playableBroadcastStatusList: SQL = sql.raw(
  PLAYABLE_BROADCAST_STATUSES.map((status) => `'${status}'`).join(', '),
);

/**
 * 再生できる実体（変換済みか、DRで再生できるもの）の条件。
 *
 * @param alias program_mediaの別名
 * @returns where句に入れるSQLの断片
 */
export const playableMediaSql = (alias: string): SQL => {
  const m = sql.raw(alias);
  return sql`${m}.deleted_at is null and (
  (${m}.kind = 'converted' and ${m}.status = 'ready' and ${m}.path is not null)
  or (${m}.kind = 'broadcast' and ${m}.status in (${playableBroadcastStatusList}))
)`;
};
