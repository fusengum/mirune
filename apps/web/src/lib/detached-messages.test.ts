import { describe, expect, it } from 'vitest';
import { describeDetachedUntil } from './detached-messages';

const INTERNAL = /ring|TS\b|HEVC|mirakc|orphan|detached|data-file/i;

describe('describeDetachedUntil', () => {
  it('期限を日本時間で案内する', () => {
    const text = describeDetachedUntil(new Date('2026-11-09T10:30:00Z'));
    expect(text).toBe(
      'この局は全録から外れています。DR（放送画質）は11/9（月）19:30ごろまで再生できます。',
    );
  });

  it('期限が分からなければ、期限を言わない', () => {
    expect(describeDetachedUntil(null)).toBe(
      'この局は全録から外れています。DR（放送画質）は、視聴できる日数を過ぎると削除されます。',
    );
  });

  it('ですます調で「。」で閉じ、内部の言葉を出さない', () => {
    for (const text of [describeDetachedUntil(new Date()), describeDetachedUntil(null)]) {
      expect(text?.endsWith('。')).toBe(true);
      expect(text).not.toMatch(INTERNAL);
    }
  });
});
