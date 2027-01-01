/**
 * 画面に出たテロップを読み取る番組のジャンル。副作用なし。
 *
 * 設定`telops.genres`は、ARIBの大分類（content_nibble_level_1）の番号のリスト。選べる番号と「その他」の扱いは
 * CM解析するジャンル（cm-genres.ts）と共通。通販の番組は、選んだジャンルによらず対象にしない。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
import { type ProgramGenre, isShoppingProgram } from './cm-check-targets';
import { isCmGenreSelected, normalizeCmGenres } from './cm-genres';

/** 既定は情報・ワイドショー（2）、バラエティ（5）、ドキュメンタリー・教養（8） */
export const DEFAULT_TELOP_GENRES: readonly number[] = [2, 5, 8];

/** 既定のオン・オフ（asrを入れた環境でのみ効く） */
export const DEFAULT_TELOP_ENABLED = true;

/** 設定の値を整える。選べない番号を捨て、重なりを除いて、小さい順に並べる */
export const normalizeTelopGenres = normalizeCmGenres;

/**
 * 番組のテロップを読み取る対象か判定する。通販を除き、大分類のどれか1つでも選択したジャンルに入っていれば対象。
 *
 * @param genres 番組のジャンル
 * @param selected 選択したジャンル（ARIBの大分類の番号）
 * @returns 対象ならtrue
 */
export const isTelopTarget = (
  genres: readonly ProgramGenre[],
  selected: readonly number[],
): boolean => !isShoppingProgram(genres) && isCmGenreSelected(genres, selected);

/**
 * 手順を直したら（OCRのモデル、フレームの間隔、重み、しきい値、まとめの数字を変えたら）上げる。
 * 古いバージョンの行は読み直す
 */
export const TELOP_METHOD_VERSION = 1;

/** 待ち（recording_telopsのqueued）の上限。1本が長いので、新しい番組が前に入りやすいように少なくする */
export const TELOP_QUEUE_LIMIT = 2;
