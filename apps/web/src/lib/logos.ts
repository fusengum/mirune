/**
 * 局ロゴ（放送で送られているPNG。workerが集めて`station_logos`に入れる）を読む。
 *
 * 局とは (network_id, logo_id) で結びつく。番組表には`LOGO_DISPLAY_TYPES`の先のものから使う。
 *
 * @module
 */

import { createHash } from 'node:crypto';
import { fresh } from 'fresh';
import { type SQL, and, eq, inArray, sql } from 'drizzle-orm';
import { LOGO_DISPLAY_TYPES } from '@mirune/shared/domain';
import { type Database, channels, stationLogos } from '@mirune/shared/db';

/**
 * 表示向けの種類を、`LOGO_DISPLAY_TYPES`の順に並べるORDER BYの式を作る。
 *
 * 値は定数の整数なので、パラメーターにせず式に直接書く（CASEの結果の型を整数に決めるため）。
 *
 * @param typeColumn ロゴの種類の列
 * @returns ORDER BYの式
 */
export const logoDisplayOrder = (typeColumn: SQL): SQL =>
  sql`case ${typeColumn} ${sql.join(
    LOGO_DISPLAY_TYPES.map((type, rank) => sql.raw(`when ${type} then ${rank}`)),
    sql` `,
  )} else ${sql.raw(String(LOGO_DISPLAY_TYPES.length))} end`;

/** 表示向けの種類をカンマで並べたSQL（`in (5, 3)`の中身） */
export const logoDisplayTypesSql: SQL = sql.join(
  LOGO_DISPLAY_TYPES.map((type) => sql.raw(String(type))),
  sql`, `,
);

/** 局の番組表向けのロゴ */
export interface ChannelLogo {
  /** PNGのバイト列 */
  png: Buffer;
  /** ロゴの種類（放送で送られる種類の番号） */
  type: number;
  /** ロゴのバージョン（放送で送られる番号） */
  version: number;
  /** バージョン・種類・中身から決める。ロゴが差し替わると変わる */
  etag: string;
}

/**
 * 局の番組表向けのロゴを読む。
 *
 * @param db DBの接続
 * @param channelId 局のID
 * @returns ロゴ。局がない、ロゴのIDが分からない、まだ集まっていないときはnull
 */
export async function getChannelLogo(db: Database, channelId: number): Promise<ChannelLogo | null> {
  const [row] = await db
    .select({
      png: stationLogos.png,
      type: stationLogos.logoType,
      version: stationLogos.logoVersion,
    })
    .from(channels)
    .innerJoin(
      stationLogos,
      and(eq(stationLogos.networkId, channels.networkId), eq(stationLogos.logoId, channels.logoId)),
    )
    .where(and(eq(channels.id, channelId), inArray(stationLogos.logoType, [...LOGO_DISPLAY_TYPES])))
    .orderBy(logoDisplayOrder(sql`${stationLogos.logoType}`))
    .limit(1);
  if (row === undefined) return null;
  const digest = createHash('sha256').update(row.png).digest('hex').slice(0, 16);
  return { ...row, etag: `"${row.version}-${row.type}-${digest}"` };
}

/**
 * If-None-MatchがETagと合うかを判定する（複数の値と`*`、弱い比較のW/ に対応する）。
 *
 * @param header If-None-Matchヘッダーの値。ヘッダーがなければnull
 * @param etag 現在のETag
 * @returns 合えばtrue（304を返してよい）
 */
export const etagMatches = (header: string | null, etag: string): boolean =>
  fresh({ 'if-none-match': header }, { getHeader: (name) => (name === 'etag' ? etag : undefined) });
