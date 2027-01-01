/**
 * 設定「テロップの読み取り」の状況と、JSONで運ぶときの形。
 *
 * 行の形は文字起こしと同じ（番組、放送の日時と局、再生できる実体）なので、その型を使う。時刻は最初から文字列（ISO 8601）。
 * ブラウザでも使うので、DBやRedisには触れない。
 *
 * @see docs/design/transcript-search.md §8.6
 * @module
 */
import type { TelopWorkerStatus } from '@mirune/shared/queue';
import type {
  TranscriptCurrent,
  TranscriptDoneRow,
  TranscriptFailure,
  TranscriptLine,
  TranscriptRow,
} from './transcript-status-wire';

/**
 * 選べない大分類。「ニュース・報道」（0）は、為替や株価のように出し続ける表示が多く読み取られるので、
 * その表示を外す決まりができるまで選べない
 */
export const TELOP_LOCKED_GENRES: readonly number[] = [0];

/** 読み取り中の番組 */
export type TelopCurrent = TranscriptCurrent;
/** 失敗した録画の1行 */
export type TelopFailure = TranscriptFailure;
/** 待っている録画の1行 */
export type TelopRow = TranscriptRow;
/** 完了した番組の1行。lineCountは検索で当たる場面の数。0なら、テロップが残らなかった番組 */
export type TelopDoneRow = TranscriptDoneRow;
/** 「処理の状況」のテロップの読み取りの1行（待ちと実行中の数） */
export type TelopLine = TranscriptLine;

/** テロップの読み取りを受けるマシン1台ぶん（Redisのキー1つ） */
export interface TelopWorker {
  /** 画面での呼び名（マシンの表示名） */
  label: string;
  /** マシンの状態 */
  state: TelopWorkerStatus['state'];
  /** cuda・cpu。つながっていないときはnull */
  provider: string | null;
  /** OCRのファイルの取得の失敗の種類（network・space・checksumなど）。なければnull */
  error: string | null;
  /** 今の止める理由（なければnull） */
  blocked: string | null;
  /** 変換を行う時間帯（時）。なければnull（常時） */
  window: { start: number; end: number } | null;
  /** 読み取り中の番組。なければnull */
  current: TelopCurrent | null;
}

/** 設定「テロップの読み取り」の状況全体（APIの応答の形） */
export interface TelopStatus {
  /** Redisを読めたか。読めなければworkersは空 */
  readable: boolean;
  /** 設定。`genres`は読み取る大分類の番号 */
  settings: { enabled: boolean; genres: number[] };
  /** マシンごとの状態 */
  workers: TelopWorker[];
  /** 待っている録画の数（突き合わせのたびの値）。まだ数えていなければnull */
  backlog: number | null;
  /** 読み取り済みの録画の数 */
  doneTotal: number;
  /** 今日（日本時間）済んだ数と、その番組の長さの合計（ミリ秒） */
  today: { count: number; durationMs: number };
  /** 失敗した録画の数 */
  failedCount: number;
  /** 失敗した録画の一覧 */
  failures: TelopFailure[];
  /** 次に読み取る順の先頭3件（オフのときは空） */
  waiting: TelopRow[];
  /** waitingに載らない待ちの数（オフのときは0） */
  waitingMore: number;
  /** 新しく完了した順の一覧（要求した件数まで） */
  recent: TelopDoneRow[];
  /** `recent`のほかにも完了した番組がある */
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
export function parseTelopStatus(body: unknown): TelopStatus | null {
  if (typeof body !== 'object' || body === null) return null;
  const wire = body as Partial<TelopStatus>;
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
  return wire as TelopStatus;
}
