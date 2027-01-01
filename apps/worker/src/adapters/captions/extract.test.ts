import { describe, expect, it } from 'vitest';
import { PTS_MODULO } from '../playback/ts-time';
import { captionExtractArgs, toCaptionLines } from './extract';

describe('toCaptionLines', () => {
  it('字幕のPTS（秒）を、最初の映像PTSからのミリ秒にする', () => {
    const origin = 54_687 * 90_000;
    expect(
      toCaptionLines(
        [
          { pts: 54_687.5, text: 'a' },
          { pts: 54_700.0005, text: 'b' },
        ],
        origin,
      ),
    ).toEqual([
      { startMs: 500, text: 'a' },
      { startMs: 13_001, text: 'b' },
    ]);
  });

  it('PTSが33ビットで折り返したあとも、時刻が続く', () => {
    const origin = PTS_MODULO - 10 * 90_000;
    // 折り返したあとのPTSは小さい値に戻る
    const lines = toCaptionLines([{ pts: 5, text: 'a' }], origin);
    expect(lines[0]?.startMs).toBe(15_000);
  });

  it('映像より前に出た字幕は負の時刻になる（録画の頭の余白）', () => {
    expect(toCaptionLines([{ pts: 9.5, text: 'a' }], 10 * 90_000)[0]?.startMs).toBe(-500);
  });
});

describe('captionExtractArgs', () => {
  it('PTSを保って字幕だけを標準出力へ流す', () => {
    const args = captionExtractArgs('/in.ts');
    expect(args).toContain('-copyts');
    expect(args.slice(args.indexOf('-map'), args.indexOf('-map') + 2)).toEqual(['-map', '0:s:0']);
    expect(args.at(-1)).toBe('pipe:1');
    expect(args[args.indexOf('-i') + 1]).toBe('/in.ts');
  });
});
