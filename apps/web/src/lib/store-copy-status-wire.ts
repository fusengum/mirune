/**
 * 「処理の状況」の「DR（放送画質）を残す処理」の区画の形と定数。ブラウザでも使うので、DBには触れない
 * （読み出しは`store-copy-status.ts`）。
 *
 * @see docs/design/dr-store.md §16.2
 * @module
 */

/** 処理中の番組として出す数（キュー全体で同時1本なので、ふつうは1本） */
export const STORE_COPY_ACTIVE_LIMIT = 5;
/** 残せなかった番組として出す数 */
export const STORE_COPY_FAILED_LIMIT = 10;
/** 残せなかった番組として出す期間（録画の始まりからの日数） */
export const STORE_COPY_FAILED_DAYS = 7;

/** DR（放送画質）を残す処理の対象の番組1本 */
export interface StoreCopyProgram {
  /** DRの行（`program_media`）のID */
  mediaId: number;
  /** 番組のID */
  programId: number;
  /** 番組名 */
  programName: string;
  /** 局の名前 */
  channelName: string;
  /** 番組の開始時刻 */
  startAt: Date;
  /** 番組の長さ（ミリ秒）。分からなければnull */
  durationMs: number | null;
}

/** 処理中の番組 */
export interface StoreCopyActive extends StoreCopyProgram {
  /** 0〜100。まだ届いていなければnull */
  percent: number | null;
}

/** 残せなかった番組 */
export interface StoreCopyFailure extends StoreCopyProgram {
  /** DRがまだ全録の記録にあり、「やり直す」で残し直せる */
  retryable: boolean;
}

/** 「DR（放送画質）を残す処理」の区画に出す内容 */
export interface StoreCopyStatus {
  /** 処理中の番組（放送の順。{@link STORE_COPY_ACTIVE_LIMIT}本まで） */
  active: StoreCopyActive[];
  /** 処理中の数 */
  activeCount: number;
  /** 待っている番組の数 */
  pendingCount: number;
  /** 残せなかった番組（新しい順。{@link STORE_COPY_FAILED_LIMIT}件まで） */
  failures: StoreCopyFailure[];
  /** 残せなかった番組の数（{@link STORE_COPY_FAILED_DAYS}日以内） */
  failedCount: number;
}

/** 変換して残す間の、空の区画 */
export const EMPTY_STORE_COPY_STATUS: StoreCopyStatus = {
  active: [],
  activeCount: 0,
  pendingCount: 0,
  failures: [],
  failedCount: 0,
};
