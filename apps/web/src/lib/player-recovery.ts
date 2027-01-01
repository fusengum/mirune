/**
 * 再生の失敗からの立ち直り方（副作用なし）。
 *
 * hls.jsの`recoverMediaError()`（復号器を作り直して同じ位置から続ける）で直るのは、一時的な復号の失敗のみ。
 * 初期化ファイルの音声・映像の形をブラウザが扱えない（`bufferAddCodecError`）ときや、同じ断片の壊れたフレームで
 * 繰り返し止まるときは、同じ位置から何度始めても同じ失敗になる。そのときは位置を数秒ずらして、セッションを
 * 作り直す。ずらすのは近い位置で続けて失敗した間だけで、回数に上限を付ける（上限を超えたら利用者に知らせる）。
 *
 * @see docs/design/playback.md §12
 * @module
 */

/** 作り直すときに、止まった位置から先へずらす長さ（秒）。断片1つ（約2秒）より長く */
export const NUDGE_SEC = 3;
/** 近い位置で続けて失敗したとき、自動で作り直す回数の上限 */
export const MAX_AUTO_NUDGES = 2;
/** 前の失敗と「近い位置」とみなす幅（秒）。自動でずらした先（上限まで）を含む長さ */
export const SAME_AREA_SEC = 15;

/** 立て直し（recoverMediaError）では直らない、hls.jsのエラーの種類 */
const UNRECOVERABLE_DETAILS = new Set(['bufferAddCodecError', 'bufferIncompatibleCodecsError']);

/**
 * 立て直しでは直らないエラーか
 *
 * @param details hls.jsのエラーの詳細
 * @returns 直らないときはtrue
 */
export const isUnrecoverableDetails = (details: string | undefined): boolean =>
  details !== undefined && UNRECOVERABLE_DETAILS.has(details);

/** 続けて失敗した位置の記録 */
export interface FailureMemory {
  /** 失敗した位置（秒） */
  positionSec: number;
  /** 近い位置で続けて失敗した回数 */
  count: number;
}

/**
 * 失敗を記録する。前の失敗の近くなら回数を重ね、離れた位置なら数え直す
 *
 * @param previous 前の失敗の記録（なければnull）
 * @param positionSec 失敗した位置（秒）
 * @returns 新しい記録
 */
export function rememberFailure(
  previous: FailureMemory | null,
  positionSec: number,
): FailureMemory {
  const near = previous !== null && Math.abs(positionSec - previous.positionSec) <= SAME_AREA_SEC;
  return { positionSec, count: near ? previous.count + 1 : 1 };
}

/**
 * 自動で作り直してよいか（上限まで）
 *
 * @param memory 失敗の記録
 * @returns 作り直してよいときはtrue
 */
export const canAutoNudge = (memory: FailureMemory): boolean => memory.count <= MAX_AUTO_NUDGES;

/**
 * 「もう一度再生する」で始める位置。直前の失敗の近くから始め直すときは、少し先へずらす（同じ位置は同じ失敗になる）。
 * 失敗の記録がない（通信の失敗、中断など）、または離れた位置から始めるときは、そのまま
 *
 * @param memory 直前の失敗の記録（なければnull）
 * @param resumeSec 始めたい位置（秒）
 * @returns 始める位置（秒）
 */
export function retryStartSec(memory: FailureMemory | null, resumeSec: number): number {
  if (memory === null || Math.abs(resumeSec - memory.positionSec) > SAME_AREA_SEC) return resumeSec;
  return Math.max(resumeSec, memory.positionSec) + NUDGE_SEC;
}

/** サーバーへ送るエラーの知らせ。個人を特定する値は入れない（文言の中のURLはホスト名を落とす） */
export interface PlaybackErrorReport {
  /** 再生している映像のID */
  mediaId: number;
  /** hls.js、またはブラウザの映像（video）、Safariのそのままの再生（native） */
  source: 'hls.js' | 'video';
  /** エラーの種類 */
  type: string;
  /** エラーの詳細 */
  details: string;
  /** エラーの文言。{@link sanitizeReportText}で整える */
  message: string;
  /** 失敗した位置（秒） */
  positionSec: number;
  /** このあと画面がしたこと。recover：立て直し、nudge：位置をずらして作り直し、fail：利用者に知らせた */
  action: 'recover' | 'nudge' | 'fail';
}

/** 知らせる文言の長さの上限（文字数） */
export const REPORT_TEXT_MAX = 300;

/**
 * 文言からURLのホスト名（とクエリ）を落とし、長さを切る。改行などの制御文字は空白にする
 *
 * @param text 文言（文字列以外は空にする）
 * @returns 整えた文言
 */
export function sanitizeReportText(text: unknown): string {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^/\s'")]+/gi, '')
    .replace(/\?[^\s'")]*/g, '')
    .replace(/\p{Cc}+/gu, ' ')
    .slice(0, REPORT_TEXT_MAX);
}

/** 端で待っていて、見られる範囲がこの時間伸びなければ、断片を作るプロセスが止まっていないかサーバーに尋ねる（ミリ秒） */
export const STALL_CHECK_MS = 2_000;
/** 音声の形式の変化での作り直しを、前の作り直しからこれ以上進まずに繰り返さない（秒） */
export const AUDIO_RESTART_MIN_PROGRESS_SEC = 2;

/**
 * 断片を作るプロセスが音声の形式の変化で止まったとき、止まった位置から作り直すか。作り直すなら、音声のフィルターを
 * 作り直さない指定（keepAudioFilters）を反対にして返す（壊れたフレームで止まったら付け、付けたまま正しい形式の
 * 切り替えで止まったら外す）。前の作り直しの位置から進まずにまた止まったら、作り直さない（行き来を防ぐ）
 *
 * @param input 止まったか、いまの指定、止まった位置、前に作り直した位置
 * @returns 作り直すときは新しい指定。作り直さないときはnull
 */
export function decideAudioRestart(input: {
  /** 音声の形式の変化で止まったか */
  failed: boolean;
  /** いまの、音声のフィルターを作り直さない指定 */
  keepAudioFilters: boolean;
  /** 止まった位置（タイムラインの秒） */
  positionSec: number;
  /** 前に作り直した位置（タイムラインの秒）。なければnull */
  lastRestartSec: number | null;
}): { keepAudioFilters: boolean } | null {
  if (!input.failed) return null;
  if (
    input.lastRestartSec !== null &&
    Math.abs(input.positionSec - input.lastRestartSec) < AUDIO_RESTART_MIN_PROGRESS_SEC
  ) {
    return null;
  }
  return { keepAudioFilters: !input.keepAudioFilters };
}
