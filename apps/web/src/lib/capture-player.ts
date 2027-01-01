/**
 * 再生画面のキャプチャの結果の通知。副作用なし。
 *
 * @see docs/design/capture.md §7.1
 * @module
 */

/** 通知に添えるリンクの文言 */
export const CAPTURE_LINK_LABEL = 'キャプチャを表示';
/** 通知のリンク先（キャプチャの画面） */
export const CAPTURES_HREF = '/captures';

/** キャプチャの結果の通知 */
export interface CaptureNotice {
  /** 成功（`done`）か失敗（`failed`）か */
  kind: 'done' | 'failed';
  /** 画面に出す文 */
  text: string;
}

/**
 * キャプチャの応答から、通知の文を決める
 *
 * @param status 応答のHTTPのステータス（失敗して届かなければ0）
 * @param withCaptions 字幕を重ねたか
 * @returns 通知
 */
export function captureNoticeOf(status: number, withCaptions: boolean): CaptureNotice {
  if (status === 201) {
    return {
      kind: 'done',
      text: withCaptions ? '字幕ありでキャプチャしました。' : 'キャプチャしました。',
    };
  }
  if (status === 503) {
    return {
      kind: 'failed',
      text: 'ほかのキャプチャの処理中です。しばらくしてから、もう一度お試しください。',
    };
  }
  return { kind: 'failed', text: 'キャプチャできませんでした。' };
}
