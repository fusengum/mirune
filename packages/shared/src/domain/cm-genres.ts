/**
 * CM解析する番組のジャンル。副作用なし。
 *
 * 設定`cm.genres`は、ARIBの大分類（content_nibble_level_1）の番号のリスト。coordinator（積む・片づける・録画データを
 * 残す）とweb（設定の画面、番組の詳細の案内）が同じ判定を使う。
 *
 * @see docs/design/cm-detection.md §4.23
 * @module
 */
import { type ProgramGenre, isShoppingProgram } from './cm-check-targets';

/** 選べる大分類：0x0〜0xB（ニュース・報道〜福祉）と0xF（その他）。0xC〜0xEは予備・拡張で、番組の分類ではない */
export const CM_GENRE_CHOICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15] as const;

/** ジャンルのない番組・選べない大分類の番組を入れる大分類（その他） */
export const CM_GENRE_OTHER = 15;

/** 既定の「よく見るジャンル」：ドラマ、アニメ・特撮、バラエティ、映画 */
export const DEFAULT_CM_GENRES: readonly number[] = [3, 5, 6, 7];

/**
 * 選べる大分類か。
 *
 * @param lv1 大分類の番号
 * @returns 選べる大分類ならtrue
 */
export const isCmGenreChoice = (lv1: number): boolean =>
  (CM_GENRE_CHOICES as readonly number[]).includes(lv1);

/**
 * 設定の値を整える。選べない番号を捨て、重なりを除いて、小さい順に並べる。
 *
 * @param values 設定の値
 * @returns 整えた大分類の番号
 */
export function normalizeCmGenres(values: readonly number[]): number[] {
  return CM_GENRE_CHOICES.filter((choice) => values.includes(choice));
}

/**
 * 番組が属する大分類（重なりなし、小さい順）。ジャンルのない番組と、選べない大分類（0xC〜0xE）のジャンルは
 * 「その他」（0xF）として数える。
 *
 * @param genres 番組のジャンル
 * @returns 大分類の番号
 */
export function cmGenresOfProgram(genres: readonly ProgramGenre[]): number[] {
  const majors = genres.map((g) => (isCmGenreChoice(g.lv1) ? g.lv1 : CM_GENRE_OTHER));
  return normalizeCmGenres(majors.length === 0 ? [CM_GENRE_OTHER] : majors);
}

/**
 * 選んだジャンルのどれか1つでも番組が属しているか。複数のジャンルを持つ番組は、1つでも当たれば解析する。
 *
 * @param genres 番組のジャンル
 * @param selected 選んだ大分類の番号
 * @returns 属していればtrue
 */
export function isCmGenreSelected(
  genres: readonly ProgramGenre[],
  selected: readonly number[],
): boolean {
  return cmGenresOfProgram(genres).some((lv1) => selected.includes(lv1));
}

/**
 * 番組ごとのCM解析の対象か。通販の番組は、選んだジャンルによらず対象にしない（docs/design/cm-detection.md §4.20）。
 * 確かめの録画の選び方とロゴ作りは、この判定を使わない（ジャンルの設定の影響を受けない）。
 *
 * @param genres 番組のジャンル
 * @param selected 選んだ大分類の番号
 * @returns 対象ならtrue
 */
export const isCmDetectionTarget = (
  genres: readonly ProgramGenre[],
  selected: readonly number[],
): boolean => !isShoppingProgram(genres) && isCmGenreSelected(genres, selected);
