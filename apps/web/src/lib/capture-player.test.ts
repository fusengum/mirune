import { describe, expect, it } from 'vitest';
import { captureNoticeOf } from './capture-player';

describe('キャプチャのカード', () => {
  it('撮れたら、字幕を重ねたかで文を分ける', () => {
    expect(captureNoticeOf(201, false)).toEqual({ kind: 'done', text: 'キャプチャしました。' });
    expect(captureNoticeOf(201, true).text).toBe('字幕ありでキャプチャしました。');
  });

  it('ほかのキャプチャの処理中（503）と、それ以外の失敗', () => {
    expect(captureNoticeOf(503, false).text).toContain('ほかのキャプチャの処理中です。');
    for (const status of [0, 400, 404, 502]) {
      expect(captureNoticeOf(status, true)).toEqual({
        kind: 'failed',
        text: 'キャプチャできませんでした。',
      });
    }
  });
});
