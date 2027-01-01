import { describe, expect, it } from 'vitest';
import {
  BROADCAST_FALLBACK_NOTICE,
  describeLiveDelay,
  formatSpan,
  messageFor,
  playbackErrorCodes,
  playbackMessages,
} from './playback-messages';

const INTERNAL =
  /ring|TS\b|HEVC|mirakc|セッション|ストリーム|トランスコード|ジョブ|API|ffmpeg|NVENC/i;

describe('再生の失敗の文言', () => {
  it('すべての失敗のコードに利用者向けの文言があり、内部の用語を含まず、「。」で終わる', () => {
    for (const code of playbackErrorCodes) {
      const text = playbackMessages[code];
      expect(text.endsWith('。'), code).toBe(true);
      expect(INTERNAL.test(text), code).toBe(false);
    }
    expect(INTERNAL.test(BROADCAST_FALLBACK_NOTICE)).toBe(false);
    expect(BROADCAST_FALLBACK_NOTICE.endsWith('。')).toBe(true);
  });

  it('知らないコードは「再生の準備ができませんでした」に寄せる', () => {
    expect(messageFor('transcode_busy')).toBe(playbackMessages.transcode_busy);
    expect(messageFor('???')).toBe(playbackMessages.unavailable);
    expect(messageFor(undefined)).toBe(playbackMessages.unavailable);
  });
});

describe('formatSpan', () => {
  it('分と秒の間は半角の空白で区切る', () => {
    expect(formatSpan(45)).toBe('45秒');
    expect(formatSpan(80)).toBe('1分20秒');
    expect(formatSpan(120)).toBe('2分');
    expect(formatSpan(0.4)).toBe('0秒');
  });
});

describe('describeLiveDelay（録画中の番組を始めから再生するときの案内）', () => {
  it('録画中でなければ案内を出さない', () => {
    expect(describeLiveDelay(null)).toBeNull();
  });

  it('生放送の少し前まで再生できると伝える。遅れが小さければ、ほぼ生放送', () => {
    expect(describeLiveDelay(4)).toBe('放送中の番組です。ほぼ生放送の時点まで再生できます。');
    expect(describeLiveDelay(80)).toBe('放送中の番組です。生放送の約1分20秒前まで再生できます。');
    expect(describeLiveDelay(12)).toBe('放送中の番組です。生放送の約12秒前まで再生できます。');
  });

  it('内部の用語を含まず、「。」で終わる', () => {
    for (const sec of [0, 9, 10, 59, 61, 300]) {
      const text = describeLiveDelay(sec) ?? '';
      expect(text.endsWith('。')).toBe(true);
      expect(INTERNAL.test(text)).toBe(false);
    }
  });
});
