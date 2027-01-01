/**
 * 番組の残し方（`store.mode`。変換して残す／DR（放送画質）のまま残す）を読む。
 *
 * 画面（処理の状況、全録の状態、一覧、詳細、変換・ルールの設定、全録のしくみ）が、方式に合わせて文と項目を変えるために読む。
 *
 * @see docs/design/dr-store.md §16
 * @module
 */
import { type Database, readSetting } from '@mirune/shared/db';
import type { StoreMode } from '@mirune/shared/domain';

/**
 * 番組の残し方を読む
 *
 * @param db DBの接続
 * @returns 番組の残し方。設定がなければ既定（変換して残す）
 */
export async function loadStoreMode(db: Database): Promise<StoreMode> {
  return readSetting(db, 'store.mode');
}
