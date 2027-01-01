/**
 * 「処理の状況」の「録画のバックアップ」の区画の形。ブラウザでも使うので、DBには触れない（読み出しは`export-status.ts`）。
 *
 * @see docs/design/export.md §8.2
 * @module
 */

/** コピー中の番組として出す数（キュー全体で同時1本なので、ふつうは1本） */
export const EXPORT_ACTIVE_LIMIT = 5;

/** コピー中の1本 */
export interface ExportActiveItem {
  targetName: string;
  mediaId: number;
  targetId: number;
  programName: string;
  channelName: string;
  startAt: Date;
  durationMs: number | null;
  /** DR（放送画質）のコピーか */
  broadcast: boolean;
  /** 0〜100。まだ届いていなければnull */
  percent: number | null;
}

/** 失敗のある書き出し先 */
export interface ExportFailedTarget {
  targetId: number;
  targetName: string;
  count: number;
}

/** 「録画のバックアップ」の区画に出す内容 */
export interface ExportProcessingStatus {
  /** バックアップ先が1つ以上ある（なければ区画を出さない） */
  visible: boolean;
  /** 全録の書き込みが遅れていて、コピーを一時停止している */
  held: boolean;
  /** コピー中（{@link EXPORT_ACTIVE_LIMIT}本まで） */
  active: ExportActiveItem[];
  /** 待ちの本数（コピー中を除く） */
  pendingCount: number;
  /** 失敗の本数 */
  failedCount: number;
  /** 失敗のある書き出し先 */
  failures: ExportFailedTarget[];
}

/** バックアップ先がないときの、出さない区画 */
export const EMPTY_EXPORT_STATUS: ExportProcessingStatus = {
  visible: false,
  held: false,
  active: [],
  pendingCount: 0,
  failedCount: 0,
  failures: [],
};
