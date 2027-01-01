/**
 * 続きから再生の位置の取り決め（副作用なし）。
 *
 * 位置は「放送の番組の先頭（programs.start_at）からのミリ秒」で持つ。再生画面の位置は録画（記録）の頭からの秒で、
 * 録画の頭は番組の先頭とずれることがある（録画が途中で分かれた、途中から録画が始まった）。放送の時間軸に直しておけば、
 * DR（放送画質）でも変換済みでも、分かれた録画のどれを開いても、同じ場面を指す。
 *
 * @see docs/design/playback.md §10
 * @module
 */

/** 続きの位置として扱う最小の位置（秒）。これより手前は「始めから」と変わらないので、続きの位置として扱わない */
export const MIN_RESUME_SEC = 10;
/** 終わり近くとみなす長さの、全長に対する割合（3 %）。下限と上限は{@link FINISH_MIN_SEC}・{@link FINISH_MAX_SEC} */
const FINISH_RATIO = 0.03;
/** 終わり近くとみなす長さの下限（秒）。短い番組で数秒にならないように */
const FINISH_MIN_SEC = 30;
/** 終わり近くとみなす長さの上限（秒）。長い映画で数十分にならないように */
const FINISH_MAX_SEC = 300;

/**
 * 終わりまでの残りがこの秒数以内なら、見終わったとみなす
 *
 * @param totalSec 全長（秒）
 * @returns 終わり近くとみなす長さ（秒）
 */
export function finishWindowSec(totalSec: number): number {
  return Math.min(FINISH_MAX_SEC, Math.max(FINISH_MIN_SEC, totalSec * FINISH_RATIO));
}

/**
 * 録画の頭が、番組の先頭より何ミリ秒後か（録画の頭が分からなければ番組の先頭と同じ。先頭より前なら負）
 *
 * @param recordedFrom 録画の頭の時刻。分からなければ`null`
 * @param programStart 番組の先頭の時刻
 * @returns ミリ秒
 */
export function recordOffsetMs(recordedFrom: Date | null, programStart: Date): number {
  return recordedFrom === null ? 0 : recordedFrom.getTime() - programStart.getTime();
}

/** 位置を決める録画（記録）の情報 */
export interface WatchBasis {
  /** 録画の頭が番組の先頭より何ミリ秒後か（`recordOffsetMs`） */
  offsetMs: number;
  /** 録画の長さ（秒）。録画中は伸びていくので使わない */
  totalSec: number;
  /** 放送中で、DR（放送画質）を録画している最中。終わりに達しないので、見終わった扱いにしない */
  recording: boolean;
}

/** 保存する値。見終わったか、続きの位置（番組の先頭からのミリ秒）か */
export type WatchSave = { finished: true } | { finished: false; positionMs: number };

/**
 * 再生画面が報せた位置（録画の頭からの秒）を、保存する値にする。
 * 終わり近くなら「見終わった」（位置は消す）。録画中の番組は、見終わった扱いにしない。
 *
 * @param positionSec 再生画面が報せた位置（録画の頭からの秒）
 * @param basis 位置を決める録画の情報
 * @returns 保存する値
 */
export function decideWatchSave(positionSec: number, basis: WatchBasis): WatchSave {
  const raw = Number.isFinite(positionSec) ? Math.max(0, positionSec) : 0;
  if (!basis.recording && basis.totalSec > 0) {
    const position = Math.min(raw, basis.totalSec);
    if (basis.totalSec - position <= finishWindowSec(basis.totalSec)) return { finished: true };
    return { finished: false, positionMs: toProgramMs(position, basis) };
  }
  return { finished: false, positionMs: toProgramMs(raw, basis) };
}

/**
 * 録画の頭からの秒を、番組の先頭からのミリ秒にする
 *
 * @param positionSec 録画の頭からの秒
 * @param basis 位置を決める録画の情報
 * @returns 番組の先頭からのミリ秒（0以上）
 */
function toProgramMs(positionSec: number, basis: WatchBasis): number {
  return Math.max(0, Math.round(positionSec * 1000 + basis.offsetMs));
}

/** 保存してある値（利用者 × 番組） */
export interface StoredWatch {
  /** 続きの位置（番組の先頭からのミリ秒） */
  positionMs: number;
  /** 見終わったか */
  finished: boolean;
}

/**
 * 開く録画で続きから始める位置（録画の頭からの秒）。なければnull：見終わった、始めに近い、
 * この録画の範囲の外（分かれた別の録画で見ていた）、終わり近く。
 *
 * @param stored 保存してある値
 * @param basis 開く録画の情報
 * @returns 録画の頭からの秒。続きがなければ`null`
 */
export function resumeSecOf(stored: StoredWatch | null, basis: WatchBasis): number | null {
  if (stored === null || stored.finished) return null;
  const sec = (stored.positionMs - basis.offsetMs) / 1000;
  if (!Number.isFinite(sec) || sec < MIN_RESUME_SEC) return null;
  if (!basis.recording && basis.totalSec > 0) {
    if (basis.totalSec - sec <= finishWindowSec(basis.totalSec)) return null;
  }
  return Math.floor(sec);
}

/** 録画一覧・番組表の「続きから」の表示に使う、見た割合 */
export interface WatchProgress {
  /** 見た割合（0〜1）。見終わっていれば1 */
  ratio: number;
  finished: boolean;
}

/**
 * 番組の長さ（放送の長さ）に対する、見た割合。始めに近い位置と、記録のない番組はnull（「続きから」を出さない）
 *
 * @param stored 保存してある値
 * @param programDurationMs 番組の長さ（ミリ秒）
 * @returns 見た割合。出さないときは`null`
 */
export function progressOf(
  stored: StoredWatch | null,
  programDurationMs: number,
): WatchProgress | null {
  if (stored === null) return null;
  if (stored.finished) return { ratio: 1, finished: true };
  if (stored.positionMs < MIN_RESUME_SEC * 1000 || programDurationMs <= 0) return null;
  return {
    ratio: Math.min(0.99, Math.max(0.01, stored.positionMs / programDurationMs)),
    finished: false,
  };
}
