/**
 * 設定（settings）の読み書き。
 *
 * 値の検査と既定値は`domain/settings`の定義に従う。CM解析・字幕・文字起こし・テロップのジャンルの設定は、
 * 値の形が違っても既定に戻して読む。
 *
 * @module
 */
import { eq, inArray, sql } from 'drizzle-orm';
import { ZodError } from 'zod';
import { DEFAULT_CAPTION_GENRES, normalizeCaptionGenres } from '../domain/caption-genres';
import { DEFAULT_CM_GENRES, normalizeCmGenres } from '../domain/cm-genres';
import {
  DEFAULT_TELOP_ENABLED,
  DEFAULT_TELOP_GENRES,
  normalizeTelopGenres,
} from '../domain/telop-genres';
import {
  DEFAULT_TRANSCRIPT_ENABLED,
  DEFAULT_TRANSCRIPT_GENRES,
  normalizeTranscriptGenres,
} from '../domain/transcript-genres';
import {
  type SettingKey,
  type SettingValue,
  parseSetting,
  settingDefinitions,
} from '../domain/settings';
import type { Database } from './client';
import { settings } from './schema';

/** DB、またはトランザクションの中 */
type Queryable = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * 設定の値を読む。行がなければ既定値を返す（seedの前でも動く）。
 *
 * @param db 問い合わせ先のDB
 * @param key 設定のキー
 * @returns 検査した値
 */
export async function readSetting<K extends SettingKey>(
  db: Queryable,
  key: K,
): Promise<SettingValue<K>> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, key));
  return parseSetting(key, row === undefined ? settingDefinitions[key].default : row.value);
}

/**
 * 複数の設定を1回の問い合わせで読む。並びは`keys`のまま。行がなければ既定値、値は{@link readSetting}と同じく検査する。
 *
 * @param db 問い合わせ先のDB
 * @param keys 設定のキー
 * @returns `keys`と同じ並びの値
 */
export async function readSettings<const K extends readonly SettingKey[]>(
  db: Queryable,
  keys: K,
): Promise<{ [I in keyof K]: K[I] extends SettingKey ? SettingValue<K[I]> : never }> {
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings)
    .where(inArray(settings.key, [...keys]));
  const stored = new Map(rows.map((row) => [row.key, row.value]));
  return keys.map((key) =>
    parseSetting(key, stored.has(key) ? stored.get(key) : settingDefinitions[key].default),
  ) as { [I in keyof K]: K[I] extends SettingKey ? SettingValue<K[I]> : never };
}

/**
 * 設定を書く。値は検査してから入れる。JSONのnullはSQLのNULLと区別して書く。
 *
 * @param db 書き込み先のDB
 * @param key 設定のキー
 * @param value 書く値
 */
export async function writeSetting<K extends SettingKey>(
  db: Queryable,
  key: K,
  value: SettingValue<K>,
): Promise<void> {
  const checked = parseSetting(key, value);
  const stored = checked ?? sql`'null'::jsonb`;
  await db
    .insert(settings)
    .values({ key, value: stored })
    .onConflictDoUpdate({ target: settings.key, set: { value: stored } });
}

/**
 * CM解析するジャンル（設定`cm.genres`、ARIBの大分類）を読む。
 *
 * 行がなければ既定、値の形が違えば（手で書き換えられたとき）既定に戻して読む。
 *
 * @see docs/design/cm-detection.md §4.23
 * @param db 問い合わせ先のDB
 * @returns ARIBの大分類のコード
 */
export async function readCmGenres(db: Database): Promise<number[]> {
  try {
    return normalizeCmGenres(await readSetting(db, 'cm.genres'));
  } catch (error) {
    // 値の形が違うときのみ既定にする（DBに読めなかったときは、誤って外さないよう投げる）
    if (error instanceof ZodError) return [...DEFAULT_CM_GENRES];
    throw error;
  }
}

/**
 * 字幕を取り出すジャンル（設定`captions.genres`、ARIBの大分類）を読む。
 *
 * 行がなければ既定（すべて）、値の形が違えば既定に戻して読む。DBを読めなければ投げる（誤って片づけないため）。
 *
 * @see docs/design/caption-search.md §2.6
 * @param db 問い合わせ先のDB
 * @returns ARIBの大分類のコード
 */
export async function readCaptionGenres(db: Database): Promise<number[]> {
  try {
    return normalizeCaptionGenres(await readSetting(db, 'captions.genres'));
  } catch (error) {
    if (error instanceof ZodError) return [...DEFAULT_CAPTION_GENRES];
    throw error;
  }
}

/**
 * 音声の文字起こしの設定（`transcripts.enabled`と`transcripts.genres`）を読む。
 *
 * 行がなければ既定、値の形が違えば（手で書き換えられたとき）その設定のみ既定に戻して読む。DBを読めなければ投げる。
 *
 * @see docs/design/transcript-search.md §7.5
 * @param db 問い合わせ先のDB
 * @returns 有効かどうかと、対象のジャンル（ARIBの大分類のコード）
 */
export async function readTranscriptSettings(
  db: Database,
): Promise<{ enabled: boolean; genres: number[] }> {
  const read = async <T>(load: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await load();
    } catch (error) {
      if (error instanceof ZodError) return fallback;
      throw error;
    }
  };
  return {
    enabled: await read(() => readSetting(db, 'transcripts.enabled'), DEFAULT_TRANSCRIPT_ENABLED),
    genres: await read(
      async () => normalizeTranscriptGenres(await readSetting(db, 'transcripts.genres')),
      [...DEFAULT_TRANSCRIPT_GENRES],
    ),
  };
}

/**
 * テロップの読み取りの設定（`telops.enabled`と`telops.genres`）を読む。読み方は{@link readTranscriptSettings}と同じ。
 *
 * @see docs/design/transcript-search.md §8.6
 * @param db 問い合わせ先のDB
 * @returns 有効かどうかと、対象のジャンル（ARIBの大分類のコード）
 */
export async function readTelopSettings(
  db: Database,
): Promise<{ enabled: boolean; genres: number[] }> {
  const read = async <T>(load: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await load();
    } catch (error) {
      if (error instanceof ZodError) return fallback;
      throw error;
    }
  };
  return {
    enabled: await read(() => readSetting(db, 'telops.enabled'), DEFAULT_TELOP_ENABLED),
    genres: await read(
      async () => normalizeTelopGenres(await readSetting(db, 'telops.genres')),
      [...DEFAULT_TELOP_GENRES],
    ),
  };
}
