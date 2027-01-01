/**
 * 音声を文字起こしする番組のジャンル。副作用なし。
 *
 * 設定`transcripts.genres`は、ARIBの大分類（content_nibble_level_1）の番号のリスト。選べる番号と「その他」の扱いは
 * CM解析するジャンル（cm-genres.ts）と共通。字幕と違い、通販の番組は選んだジャンルによらず対象にしない。
 *
 * @see docs/design/transcript-search.md §7.5
 * @module
 */
import { type ProgramGenre, isShoppingProgram } from './cm-check-targets';
import { CM_GENRE_CHOICES, isCmGenreSelected, normalizeCmGenres } from './cm-genres';

/** 既定はすべてのジャンル */
export const DEFAULT_TRANSCRIPT_GENRES: readonly number[] = CM_GENRE_CHOICES;

/** 既定のオン・オフ（asrを入れた環境でのみ効く） */
export const DEFAULT_TRANSCRIPT_ENABLED = true;

/** 設定の値を整える。選べない番号を捨て、重なりを除いて、小さい順に並べる */
export const normalizeTranscriptGenres = normalizeCmGenres;

/**
 * 番組の音声を文字起こしする対象か判定する。通販を除き、大分類のどれか1つでも選択したジャンルに入っていれば対象。
 *
 * @param genres 番組のジャンル
 * @param selected 選択したジャンル（ARIBの大分類の番号）
 * @returns 対象ならtrue
 */
export const isTranscriptTarget = (
  genres: readonly ProgramGenre[],
  selected: readonly number[],
): boolean => !isShoppingProgram(genres) && isCmGenreSelected(genres, selected);

/**
 * 選択したジャンルが、選べるものすべてか判定する。
 *
 * @param selected 選択したジャンル（ARIBの大分類の番号）
 * @returns すべてならtrue
 */
export const isAllTranscriptGenres = (selected: readonly number[]): boolean =>
  CM_GENRE_CHOICES.every((choice) => selected.includes(choice));

/** 手順を直したら（モデルと決まりの数字を変えたら）上げる。古いバージョンの行は起こし直す */
export const TRANSCRIPT_METHOD_VERSION = 2;

/** 使うモデルの名前（recording_transcripts.model） */
export const TRANSCRIPT_MODEL = 'large-v3-turbo';

/** 待ち（recording_transcriptsのqueued）の上限。突き合わせのたびに、足りないぶんだけ積む */
export const TRANSCRIPT_QUEUE_LIMIT = 4;
