/**
 * テーブルの定義で共通に使う列の部品。主キー、時刻、created_at・updated_at、text列のCHECK制約、bytea。
 *
 * @see docs/design/skeleton.md §3.3
 * @module
 */
import { bigint, customType, timestamp } from 'drizzle-orm/pg-core';
import { type AnyColumn, type SQL, sql } from 'drizzle-orm';

/**
 * 主キーの列（`id bigint generated always as identity`）。
 *
 * @returns `id`列の定義
 */
export const identityId = () =>
  bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity();

/**
 * bigint列（JavaScriptのnumberで読み書きする）。
 *
 * @param name 列の名前
 * @returns 列の定義
 */
export const bigintColumn = (name: string) => bigint(name, { mode: 'number' });

/**
 * タイムゾーンつきの時刻の列（Dateで読み書きする）。
 *
 * @param name 列の名前
 * @returns 列の定義
 */
export const timestamptz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

/** 全テーブルに持つ`created_at`と、更新のたびに現在時刻へ変わる`updated_at` */
export const timestamps = {
  createdAt: timestamptz('created_at').notNull().defaultNow(),
  updatedAt: timestamptz('updated_at')
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

/**
 * text列の値を列挙するCHECK制約の式。Postgresのenum型は使わない。値を増やすときに`ALTER TYPE`を避けるため。
 *
 * @see docs/design/skeleton.md §3.1
 * @param column 検査する列
 * @param values 許す値の一覧（SQLの文字列として埋め込むので、引用符を含まない固定の値に限る）
 * @returns `column in (...)`のSQLの式
 */
export function oneOf(column: AnyColumn, values: readonly string[]): SQL {
  const list = sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql`, `,
  );
  return sql`${column} in (${list})`;
}

/** バイナリの列の型（bytea）。NodeではBufferで読み書きする */
export const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType: () => 'bytea',
  fromDriver: (value) => Buffer.from(value),
  toDriver: (value) => value,
});
