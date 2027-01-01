import { describe, expect, it } from 'vitest';
import { frameArgs, pngSize } from './capture';

describe('キャプチャのffmpegの引数', () => {
  it('変換済みは3秒手前に入力の側で移り、出力の側で撮る位置まで進める', () => {
    const args = frameArgs({ kind: 'file', path: '/a.ts', seekSec: 43.07 }, '/o.png');
    expect(args.slice(3, 9)).toEqual(['-ss', '40.070', '-i', '/a.ts', '-ss', '3.000']);
    // 頭の近くは入力の側で移らない
    const head = frameArgs({ kind: 'file', path: '/a.ts', seekSec: 1.5 }, '/o.png');
    expect(head.slice(3, 7)).toEqual(['-i', '/a.ts', '-ss', '1.500']);
  });

  it('DRは標準入力から読み、出力の側で進める', () => {
    expect(frameArgs({ kind: 'pipe', seekSec: 2.5 }, '/o.png').slice(3, 7)).toEqual([
      '-i',
      'pipe:0',
      '-ss',
      '2.500',
    ]);
  });

  it('PNGの大きさを読む。PNGでなければnull', () => {
    const png = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.writeUInt32BE(1920, 16);
    png.writeUInt32BE(1080, 20);
    expect(pngSize(png)).toEqual({ width: 1920, height: 1080 });
    expect(pngSize(Buffer.from('not a png at all, really not'))).toBeNull();
  });
});
