/**
 * 音声の文字起こしの設定の読み書き。`transcripts.enabled`と`transcripts.genres`（ARIBの大分類）で、このMiruneで共通の設定。
 *
 * 保存したあとの片づけ（外したジャンルの文字起こしを消す）と積み直しはcoordinatorが行う（突き合わせのシグナルで動く）。
 *
 * @see docs/design/transcript-search.md §7.5
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type Database,
  programs,
  readTranscriptSettings,
  recordingTranscripts,
  recordings,
  writeSetting,
} from '@mirune/shared/db';
import {
  CM_GENRE_CHOICES,
  isCmGenreChoice,
  isTranscriptTarget,
  normalizeTranscriptGenres,
  parseProgramGenres,
} from '@mirune/shared/domain';

/** 音声の文字起こしの設定 */
export interface TranscriptSettings {
  /** 文字起こしするか */
  enabled: boolean;
  /** 文字起こしするジャンルの大分類（小さい順） */
  genres: number[];
}

/**
 * 音声の文字起こしの設定を読む。
 *
 * @param db - DBの接続
 * @returns 設定
 */
export const loadTranscriptSettings = (db: Database): Promise<TranscriptSettings> =>
  readTranscriptSettings(db);

/** 保存の入力のスキーマ。どちらか、または両方。選べない番号が混じっていれば断る（黙って捨てない） */
export const transcriptSettingsSaveSchema = z
  .object({
    enabled: z.boolean().optional(),
    genres: z
      .array(z.number().int().refine(isCmGenreChoice, '選択できないジャンルです'))
      .max(CM_GENRE_CHOICES.length)
      .optional(),
  })
  .refine((v) => v.enabled !== undefined || v.genres !== undefined, '保存する項目がありません');
export type TranscriptSettingsSave = z.infer<typeof transcriptSettingsSaveSchema>;

/**
 * 保存する。ジャンルは重なりを除いて小さい順にして書く。
 *
 * @param db - DBの接続
 * @param input - 保存する設定
 * @returns 保存した値（書いていない項目は今の値）
 */
export async function saveTranscriptSettings(
  db: Database,
  input: TranscriptSettingsSave,
): Promise<TranscriptSettings> {
  if (input.enabled !== undefined) await writeSetting(db, 'transcripts.enabled', input.enabled);
  if (input.genres !== undefined) {
    await writeSetting(db, 'transcripts.genres', normalizeTranscriptGenres(input.genres));
  }
  return readTranscriptSettings(db);
}

/**
 * 保存の確認の文に出す、文字起こしの結果が消える番組の数を数える。選んだジャンルに入らない、起こし済みの録画。
 *
 * @param db - DBの接続
 * @param genres - 選んだジャンルの大分類
 * @returns 番組の数
 */
export async function countTranscriptsRemovedBy(
  db: Database,
  genres: readonly number[],
): Promise<number> {
  const rows = await db
    .select({ genres: programs.genres })
    .from(recordingTranscripts)
    .innerJoin(recordings, eq(recordings.id, recordingTranscripts.recordingId))
    .innerJoin(programs, eq(programs.id, recordings.programId))
    .where(eq(recordingTranscripts.status, 'done'));
  return rows.filter((row) => !isTranscriptTarget(parseProgramGenres(row.genres), genres)).length;
}

/**
 * 失敗した録画を起こし直す。手順のバージョンを古くして、次の突き合わせで積み直させる（`transcripts requeue`と同じ）。
 *
 * @param db - DBの接続
 * @param recordingId - 起こし直す録画の番号。失敗したすべての録画ならnull
 * @returns 積み直す対象にした録画の数
 */
export async function requeueFailedTranscripts(
  db: Database,
  recordingId: number | null,
): Promise<number> {
  const where =
    recordingId === null
      ? eq(recordingTranscripts.status, 'failed')
      : sql`${recordingTranscripts.recordingId} = ${recordingId} and ${recordingTranscripts.status} = 'failed'`;
  const updated = await db
    .update(recordingTranscripts)
    .set({ methodVersion: 0 })
    .where(where)
    .returning({ recordingId: recordingTranscripts.recordingId });
  return updated.length;
}
