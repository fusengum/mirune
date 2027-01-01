/**
 * 字幕を取り出す番組のジャンル。副作用なし。
 *
 * 設定`captions.genres`は、ARIBの大分類（content_nibble_level_1）の番号のリスト。選べる番号と「その他」の扱いは
 * CM解析するジャンル（cm-genres.ts）と共通で、違うのは既定（すべて）と、通販の番組を外さない点。
 *
 * @see docs/design/caption-search.md §2.6
 * @module
 */
import type { ProgramGenre } from './cm-check-targets';
import { CM_GENRE_CHOICES, isCmGenreSelected, normalizeCmGenres } from './cm-genres';

/** 既定はすべてのジャンル（字幕の取り出しはファイルを1回読むだけで軽いため） */
export const DEFAULT_CAPTION_GENRES: readonly number[] = CM_GENRE_CHOICES;

/** 設定の値を整える。選べない番号を捨て、重なりを除いて、小さい順に並べる */
export const normalizeCaptionGenres = normalizeCmGenres;

/**
 * 番組の字幕を取り出す対象か。大分類のどれか1つでも選んだジャンルに入っていれば対象（中分類は見ない）。
 *
 * @param genres 番組のジャンル
 * @param selected 選んだ大分類の番号
 * @returns 対象ならtrue
 */
export const isCaptionTarget = (
  genres: readonly ProgramGenre[],
  selected: readonly number[],
): boolean => isCmGenreSelected(genres, selected);

/**
 * 選んだジャンルが、選べるものすべてか。すべてなら、どの番組も対象になる。
 *
 * @param selected 選んだ大分類の番号
 * @returns すべて選んでいればtrue
 */
export const isAllCaptionGenres = (selected: readonly number[]): boolean =>
  CM_GENRE_CHOICES.every((choice) => selected.includes(choice));

/** 取り出しの手順を直したら上げる。古いバージョンの行は、ファイルが残っていれば取り出し直す */
export const CAPTION_METHOD_VERSION = 1;

/** 取り出しを待つ行の上限（行数）。突き合わせのたびに、足りないぶんだけ積む */
export const CAPTION_QUEUE_LIMIT = 50;
