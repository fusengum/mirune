/**
 * 設定「音声の文字起こし」の状況と、JSONで運ぶときの形。
 *
 * 画面（TranscriptView）は、最初はサーバーで読んだものを使い、そのあとは /api/status/transcripts を取り直して差し替える。
 * 時刻は最初から文字列（ISO 8601）で持つので、受け取ったあとに戻す手間はない。ブラウザでも使うので、DBやRedisには触れない。
 *
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import type { AsrStatus } from '@mirune/shared/queue';

/** 最近完了した番組の一覧の最初の件数 */
export const TRANSCRIPT_RECENT_FIRST = 10;
/** 最近完了した番組の一覧で、「もっと見る」で足す件数 */
export const TRANSCRIPT_RECENT_STEP = 20;

/** 文字起こし中の番組 */
export interface TranscriptCurrent {
  recordingId: number;
  /** 再生の画面を開ける実体の番号。再生できなければnull */
  playMediaId: number | null;
  programName: string;
  channelName: string;
  /** 放送の開始時刻（ISO 8601） */
  startAt: string;
  /** 番組の長さ（ミリ秒）。分からなければnull */
  programDurationMs: number | null;
  /** 文字起こしが済んだ長さ（ミリ秒） */
  doneMs: number;
  /** 文字起こしする全体の長さ（ミリ秒） */
  totalMs: number;
}

/** 文字起こしを受けるマシン1台ぶん（Redisのキー1つ） */
export interface TranscriptWorker {
  /** 画面での呼び名（マシンの表示名） */
  label: string;
  /** 文字起こしを追加しているか */
  configured: boolean;
  /** マシンの状態 */
  state: AsrStatus['state'];
  /** 処理に使うデバイス（cuda・cpuなど）。つながっていないときはnull */
  device: string | null;
  /** モデルの取得の進み。取得していなければnull */
  download: AsrStatus['download'];
  /** 取得の失敗の種類（network・space・checksumなど）。なければnull */
  error: string | null;
  /** 今の止める理由（なければnull） */
  blocked: string | null;
  /** 変換を行う時間帯（時）。なければnull（常時） */
  window: { start: number; end: number } | null;
  /** このマシンの変換がNVIDIAのGPUか（追加していないときの案内を分けるのに使う） */
  nvidia: boolean;
  /** 文字起こし中の番組。なければnull */
  current: TranscriptCurrent | null;
}

/** 失敗した録画の1行 */
export interface TranscriptFailure {
  recordingId: number;
  programName: string;
  channelName: string;
  /** 放送の開始時刻（ISO 8601） */
  startAt: string;
  /** 番組の長さ（ミリ秒）。分からなければnull */
  programDurationMs: number | null;
  /** 失敗の理由。なければnull */
  error: string | null;
}

/** 最近の文字起こしの一覧の1行（待ちと完了で共通） */
export interface TranscriptRow {
  recordingId: number;
  programName: string;
  channelName: string;
  /** 放送の開始時刻（ISO 8601） */
  startAt: string;
  /** 番組の長さ（ミリ秒）。分からなければnull */
  programDurationMs: number | null;
  /** 再生の画面を開ける実体の番号。再生できなければnull（押せない行にする） */
  playMediaId: number | null;
}

/** 完了した番組の1行。文の数が0なら言葉がなかった番組 */
export interface TranscriptDoneRow extends TranscriptRow {
  /** 文の数 */
  lineCount: number;
}

/** 処理中の録画と進み具合（「処理の状況」の上の要約で、番組名と進捗バーを出すのに使う） */
export interface RunningRecording {
  /** 録画の番号 */
  recordingId: number;
  /** 進み具合（0〜100 %）。分からなければnull */
  percent: number | null;
}

/**
 * 進んだ長さと全体の長さから、進み具合（0〜100 %、切り捨て）を出す
 *
 * @param current 進んだ長さと全体の長さ（ミリ秒）
 * @returns 進み具合。全体の長さが0ならnull
 */
export const runningPercent = (current: { doneMs: number; totalMs: number }): number | null =>
  current.totalMs > 0 ? Math.min(100, Math.floor((current.doneMs * 100) / current.totalMs)) : null;

/** 「処理の状況」の音声の文字起こしの1行（待ちと実行中の数） */
export interface TranscriptLine {
  /** 追加している（出す）か。どのマシンも入れていなければ出さない */
  visible: boolean;
  /** Redisを読めたか */
  readable: boolean;
  waiting: number;
  running: number;
  /** 処理中の録画（マシンごと）。古いAPIの応答にはない */
  current?: RunningRecording[];
}

/** 設定「音声の文字起こし」の状況全体（APIの応答の形） */
export interface TranscriptStatus {
  /** Redisを読めたか。読めなければworkersは空 */
  readable: boolean;
  /** 設定。`genres`は文字起こしする大分類の番号 */
  settings: { enabled: boolean; genres: number[] };
  /** マシンごとの状態 */
  workers: TranscriptWorker[];
  /** 待っている録画の数（突き合わせのたびの値）。まだ数えていなければnull */
  backlog: number | null;
  /** 文字起こし済みの録画の数 */
  doneTotal: number;
  /** 今日（日本時間）済んだ数と、その番組の長さの合計（ミリ秒） */
  today: { count: number; durationMs: number };
  /** 失敗した録画の数と、新しい順の一覧（20件まで） */
  failedCount: number;
  /** 失敗した録画の一覧（新しい順） */
  failures: TranscriptFailure[];
  /** 次に文字起こしする順の先頭3件（オフのときは空） */
  waiting: TranscriptRow[];
  /** waitingに載らない待ちの数（オフのときは0） */
  waitingMore: number;
  /** 新しく完了した順の一覧（要求した件数まで） */
  recent: TranscriptDoneRow[];
  /** recentのほかにも完了した番組がある */
  recentMore: boolean;
  /** 読んだ時刻（ISO 8601） */
  generatedAt: string;
}

/**
 * JSONで受けた状況を画面で使う形にする
 *
 * @param body 受け取ったJSON
 * @returns 状況。形が違えば`null`
 */
export function parseTranscriptStatus(body: unknown): TranscriptStatus | null {
  if (typeof body !== 'object' || body === null) return null;
  const wire = body as Partial<TranscriptStatus>;
  if (
    typeof wire.readable !== 'boolean' ||
    wire.settings === undefined ||
    !Array.isArray(wire.workers) ||
    !Array.isArray(wire.failures) ||
    !Array.isArray(wire.waiting) ||
    !Array.isArray(wire.recent)
  ) {
    return null;
  }
  return wire as TranscriptStatus;
}
