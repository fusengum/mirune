/**
 * CM解析するジャンルの設定。このMiruneで共通の設定`cm.genres`（ARIBの大分類）。
 *
 * 保存したあとの片づけ（外したジャンルの順番待ちを取り消す）はcoordinatorが行う（突き合わせのシグナルで動く）。
 *
 * @see docs/design/cm-detection.md §4.23
 * @module
 */
import { z } from 'zod';
import { type Database, readCmGenres, writeSetting } from '@mirune/shared/db';
import {
  CM_GENRE_CHOICES,
  DEFAULT_CM_GENRES,
  genreMajorName,
  isCmGenreChoice,
  normalizeCmGenres,
} from '@mirune/shared/domain';

/** 画面に並べる選択肢。名前は番組表・番組ごとのルールと同じ大分類の名前 */
export interface CmGenreChoice {
  /** ARIBのジャンルの大分類の番号 */
  lv1: number;
  name: string;
}

/**
 * 画面に並べる選択肢を作る。
 *
 * @returns 選択肢
 */
export const cmGenreChoices = (): CmGenreChoice[] =>
  CM_GENRE_CHOICES.map((lv1) => ({ lv1, name: genreMajorName(lv1) ?? `ジャンル${lv1}` }));

/** CM解析するジャンルの設定 */
export interface CmGenresSettings {
  /** CM解析するジャンルの大分類（小さい順） */
  genres: number[];
  /** 「よく見るジャンルのみ」（既定）の大分類 */
  commonGenres: number[];
}

/**
 * CM解析するジャンルの設定を読む。
 *
 * @param db - DBの接続
 * @returns 設定
 */
export async function loadCmGenres(db: Database): Promise<CmGenresSettings> {
  return { genres: await readCmGenres(db), commonGenres: [...DEFAULT_CM_GENRES] };
}

/** 保存の入力のスキーマ。選べない番号が混じっていれば断る（黙って捨てない） */
export const cmGenresSaveSchema = z.object({
  genres: z
    .array(z.number().int().refine(isCmGenreChoice, '選択できないジャンルです'))
    .max(CM_GENRE_CHOICES.length),
});
export type CmGenresSave = z.infer<typeof cmGenresSaveSchema>;

/**
 * 保存する。重なりを除いて小さい順にして書く。
 *
 * @param db - DBの接続
 * @param input - 保存の入力
 * @returns 保存した値
 */
export async function saveCmGenres(db: Database, input: CmGenresSave): Promise<number[]> {
  const genres = normalizeCmGenres(input.genres);
  await writeSetting(db, 'cm.genres', genres);
  return genres;
}
