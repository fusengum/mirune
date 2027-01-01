/**
 * 字幕を取り出すジャンルの設定。このMiruneで共通の設定`captions.genres`（ARIBの大分類）。
 *
 * 保存したあとの片づけ（外したジャンルの字幕を消す）と取り出し（足したジャンルをさかのぼる）は
 * coordinatorが行う（突き合わせのシグナルで動く）。
 *
 * @see docs/design/caption-search.md §2.6
 * @module
 */
import { z } from 'zod';
import { type Database, readCaptionGenres, writeSetting } from '@mirune/shared/db';
import { CM_GENRE_CHOICES, isCmGenreChoice, normalizeCaptionGenres } from '@mirune/shared/domain';

/** 字幕を取り出すジャンルの設定 */
export interface CaptionGenresSettings {
  /** 字幕を取り出すジャンルの大分類（小さい順） */
  genres: number[];
}

/**
 * 字幕を取り出すジャンルの設定を読む。
 *
 * @param db - DBの接続
 * @returns 設定
 */
export async function loadCaptionGenres(db: Database): Promise<CaptionGenresSettings> {
  return { genres: await readCaptionGenres(db) };
}

/** 保存の入力のスキーマ。選べない番号が混じっていれば断る（黙って捨てない） */
export const captionGenresSaveSchema = z.object({
  genres: z
    .array(z.number().int().refine(isCmGenreChoice, '選択できないジャンルです'))
    .max(CM_GENRE_CHOICES.length),
});
export type CaptionGenresSave = z.infer<typeof captionGenresSaveSchema>;

/**
 * 保存する。重なりを除いて小さい順にして書く。
 *
 * @param db - DBの接続
 * @param input - 保存の入力
 * @returns 保存した値
 */
export async function saveCaptionGenres(db: Database, input: CaptionGenresSave): Promise<number[]> {
  const genres = normalizeCaptionGenres(input.genres);
  await writeSetting(db, 'captions.genres', genres);
  return genres;
}
