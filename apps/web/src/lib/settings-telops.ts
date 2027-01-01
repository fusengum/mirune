/**
 * テロップの読み取りの設定の読み書き。`telops.enabled`と`telops.genres`（ARIBの大分類）で、このMiruneで共通の設定。
 *
 * 保存したあとの片づけ（外したジャンルの結果を消す）と積み直しは、coordinatorが行う（突き合わせのシグナルで動く）。
 * 作りは文字起こし（`settings-transcripts.ts`）と同じ。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type Database,
  programs,
  readTelopSettings,
  recordingTelops,
  recordings,
  writeSetting,
} from '@mirune/shared/db';
import {
  CM_GENRE_CHOICES,
  isCmGenreChoice,
  isTelopTarget,
  normalizeTelopGenres,
  parseProgramGenres,
} from '@mirune/shared/domain';
import { TELOP_LOCKED_GENRES } from './telop-status-wire';

/** テロップの読み取りの設定 */
export interface TelopSettings {
  /** テロップを読み取るか */
  enabled: boolean;
  /** 読み取るジャンルの大分類（小さい順） */
  genres: number[];
}

/**
 * テロップの読み取りの設定を読む。
 *
 * @param db - DBの接続
 * @returns 設定
 */
export const loadTelopSettings = (db: Database): Promise<TelopSettings> => readTelopSettings(db);

/** 保存の入力のスキーマ。どちらか、または両方。選べない番号（選択できないジャンルを含む）が混じっていれば断る（黙って捨てない） */
export const telopSettingsSaveSchema = z
  .object({
    enabled: z.boolean().optional(),
    genres: z
      .array(
        z
          .number()
          .int()
          .refine(isCmGenreChoice, '選択できないジャンルです')
          .refine((lv1) => !TELOP_LOCKED_GENRES.includes(lv1), '選択できないジャンルです'),
      )
      .max(CM_GENRE_CHOICES.length)
      .optional(),
  })
  .refine((v) => v.enabled !== undefined || v.genres !== undefined, '保存する項目がありません');
export type TelopSettingsSave = z.infer<typeof telopSettingsSaveSchema>;

/**
 * 保存する。ジャンルは重なりを除いて小さい順にして書く。
 *
 * @param db - DBの接続
 * @param input - 保存する設定
 * @returns 保存した値（書いていない項目は今の値）
 */
export async function saveTelopSettings(
  db: Database,
  input: TelopSettingsSave,
): Promise<TelopSettings> {
  if (input.enabled !== undefined) await writeSetting(db, 'telops.enabled', input.enabled);
  if (input.genres !== undefined) {
    await writeSetting(db, 'telops.genres', normalizeTelopGenres(input.genres));
  }
  return readTelopSettings(db);
}

/**
 * 保存の確認の文に出す、読み取った結果が消える番組の数を数える。選んだジャンルに入らない、読み取り済みの録画。
 *
 * @param db - DBの接続
 * @param genres - 選んだジャンルの大分類
 * @returns 番組の数
 */
export async function countTelopsRemovedBy(
  db: Database,
  genres: readonly number[],
): Promise<number> {
  const rows = await db
    .select({ genres: programs.genres })
    .from(recordingTelops)
    .innerJoin(recordings, eq(recordings.id, recordingTelops.recordingId))
    .innerJoin(programs, eq(programs.id, recordings.programId))
    .where(sql`${recordingTelops.status} in ('done', 'none')`);
  return rows.filter((row) => !isTelopTarget(parseProgramGenres(row.genres), genres)).length;
}

/**
 * 失敗した録画を読み直す。手順のバージョンを古くして、次の突き合わせで積み直させる（`telops requeue`と同じ）。
 *
 * @param db - DBの接続
 * @param recordingId - 読み直す録画の番号。失敗したすべての録画ならnull
 * @returns 積み直す対象にした録画の数
 */
export async function requeueFailedTelops(
  db: Database,
  recordingId: number | null,
): Promise<number> {
  const where =
    recordingId === null
      ? eq(recordingTelops.status, 'failed')
      : sql`${recordingTelops.recordingId} = ${recordingId} and ${recordingTelops.status} = 'failed'`;
  const updated = await db
    .update(recordingTelops)
    .set({ methodVersion: 0 })
    .where(where)
    .returning({ recordingId: recordingTelops.recordingId });
  return updated.length;
}
