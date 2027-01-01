/**
 * 変換済みの番組にデータ放送を残すかの設定（`convert.keep_data_broadcast`）。このMiruneで共通。
 *
 * @see docs/design/data-broadcast-setting.md
 * @module
 */
import { z } from 'zod';
import { type Database, readSetting, writeSetting } from '@mirune/shared/db';

/** 保存の入力のスキーマ。`keep`は残すか */
export const dataBroadcastSaveSchema = z.object({ keep: z.boolean() });

/**
 * 変換済みの番組にデータ放送を残すかを読む。
 *
 * @param db - DBの接続
 * @returns 残すときtrue
 */
export const loadKeepDataBroadcast = (db: Database): Promise<boolean> =>
  readSetting(db, 'convert.keep_data_broadcast');

/**
 * 変換済みの番組にデータ放送を残すかを保存する。
 *
 * @param db - DBの接続
 * @param keep - 残すときtrue
 * @returns 保存した値
 */
export async function saveKeepDataBroadcast(db: Database, keep: boolean): Promise<boolean> {
  await writeSetting(db, 'convert.keep_data_broadcast', keep);
  return keep;
}
