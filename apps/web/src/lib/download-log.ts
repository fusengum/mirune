/**
 * ダウンロードの記録（誰がいつ何を）。
 *
 * 個人を特定する値は利用者IDのみ（名前・ログイン名・表示名は書かない）。
 * 1行のJSONにして標準出力へ出す（docker logsで追える）。DR（放送画質）はstreamer側にも、
 * 始まりと終わり（送った大きさ）を残す。
 *
 * @module
 */

/** ダウンロードの記録の1件 */
export interface DownloadLogEntry {
  /** ダウンロードした利用者のID */
  userId: number;
  /** ダウンロードした番組の実体のID */
  mediaId: number;
  /** converted：変換済み。broadcast：全録中のDR。broadcast_copy：残した番組のDR。broadcast_detached：全録から外した局のDR */
  source: string;
  /** started：応答を始めた。refused：断った（理由をreasonに） */
  outcome: 'started' | 'refused';
  /** 断った理由（`outcome`が`refused`のとき） */
  reason?: string;
  /** 要求のRangeヘッダー。なければnull */
  range?: string | null;
}

/**
 * 記録の1行（JSON）を作る。
 *
 * @param entry 記録の内容
 * @param at 記録の時刻。省略すると現在
 * @returns 1行のJSON（`event`、`at`と`entry`の項目）
 */
export function downloadLogLine(entry: DownloadLogEntry, at: Date = new Date()): string {
  return JSON.stringify({ event: 'download', at: at.toISOString(), ...entry });
}

/**
 * ダウンロードの記録を標準出力へ出す。
 *
 * @param entry 記録の内容
 */
export function logDownload(entry: DownloadLogEntry): void {
  console.info(downloadLogLine(entry));
}
