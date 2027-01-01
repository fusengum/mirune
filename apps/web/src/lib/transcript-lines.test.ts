import { describe, expect, it } from 'vitest';
import { transcriptTextAt } from './transcript-lines';

describe('transcriptTextAt', () => {
  const lines = [
    { t: 10, text: 'こんにちは' },
    { t: 12, text: 'きょうはこちらのお店に来てみました。名物のラーメンをいただきます' },
    { t: 40, text: 'はい' },
  ];

  it('始まる前と行のないところはnull', () => {
    expect(transcriptTextAt([], 5)).toBeNull();
    expect(transcriptTextAt(lines, 9.9)).toBeNull();
  });

  it('次の行が始まるまで出す', () => {
    expect(transcriptTextAt(lines, 10)).toBe('こんにちは');
    expect(transcriptTextAt(lines, 11.9)).toBe('こんにちは');
    expect(transcriptTextAt(lines, 12)).toBe(lines[1]?.text);
  });

  it('次の行が遠ければ、文の長さで見込んだ長さ（1秒＋1文字0.25秒、2〜10秒）で消す', () => {
    // 32文字：1 + 32 × 0.25 = 9秒
    expect(transcriptTextAt(lines, 20.9)).toBe(lines[1]?.text);
    expect(transcriptTextAt(lines, 21)).toBeNull();
    // 長い文も10秒まで
    const long = [{ t: 0, text: 'あ'.repeat(100) }];
    expect(transcriptTextAt(long, 9.9)).not.toBeNull();
    expect(transcriptTextAt(long, 10)).toBeNull();
    // 短い文は下限の2秒
    expect(transcriptTextAt(lines, 41.9)).toBe('はい');
    expect(transcriptTextAt(lines, 42)).toBeNull();
  });
});
