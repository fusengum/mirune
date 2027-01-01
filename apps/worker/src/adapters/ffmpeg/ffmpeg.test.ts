import { describe, expect, it } from 'vitest';
import { isVideoDecodeErrorLine, thumbnailArgs } from './ffmpeg';

describe('thumbnailArgs', () => {
  it('指定の位置へ飛び、キーフレームだけを読む', () => {
    const args = thumbnailArgs('/in.ts', '/out.jpg', 60);
    expect(args[args.indexOf('-ss') + 1]).toBe('60.00');
    expect(args[args.indexOf('-skip_frame') + 1]).toBe('nokey');
    expect(args.indexOf('-skip_frame')).toBeLessThan(args.indexOf('-i'));
    expect(args.at(-1)).toBe('/out.jpg');
  });

  it('負の位置は0にする', () => {
    const args = thumbnailArgs('/in.ts', '/out.jpg', -3);
    expect(args[args.indexOf('-ss') + 1]).toBe('0.00');
  });

  it('表示の比率に直して縮める', () => {
    const args = thumbnailArgs('/in.ts', '/out.jpg', 60);
    const filter = args[args.indexOf('-vf') + 1];
    expect(filter).toContain('/dar/');
    expect(filter).toContain('setsar=1');
  });

  it('既定は続く30枚から代表を選び、keyframeOnlyなら位置のキーフレーム1コマを使う', () => {
    const pick = thumbnailArgs('/in.ts', '/out.jpg', 60);
    expect(pick[pick.indexOf('-vf') + 1]).toMatch(/^thumbnail=30,scale=/);
    const single = thumbnailArgs('/in.ts', '/out.jpg', 60, true);
    expect(single[single.indexOf('-vf') + 1]).toMatch(/^scale=/);
    expect(single[single.indexOf('-skip_frame') + 1]).toBe('nokey');
    expect(single[single.indexOf('-frames:v') + 1]).toBe('1');
  });
});

describe('isVideoDecodeErrorLine', () => {
  it('映像のデコーダーの行だけを数え、音声のデコーダーの行（元の放送の乱れ）は数えない', () => {
    expect(isVideoDecodeErrorLine('[hevc @ 0x55d0] Could not find ref with POC 12')).toBe(true);
    expect(isVideoDecodeErrorLine('[mpeg2video @ 0x1] slice below image')).toBe(true);
    expect(isVideoDecodeErrorLine('Error while decoding stream #0:0: Invalid data')).toBe(true);
    expect(isVideoDecodeErrorLine('[aac @ 0x55d0] channel element 3.3 is not allocated')).toBe(
      false,
    );
    expect(isVideoDecodeErrorLine('Error while decoding stream #0:1: Invalid data')).toBe(false);
  });
});
