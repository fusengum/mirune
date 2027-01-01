import { describe, expect, it } from 'vitest';
import {
  UNDECODED_SOURCE_REASON,
  isGpuInputReadFailure,
  isInputReadFailure,
  isUndecodedFailure,
  isUndecodedSource,
} from './convert-failure';

describe('isInputReadFailure', () => {
  it('NVEncCが元の映像の読み取りで止まったときの行を見分ける', () => {
    expect(
      isInputReadFailure(
        '/usr/bin/tsreplace が失敗した（終了コード1）\navsw: failed to send packet to video decoder: Invalid data found when processing input.',
      ),
    ).toBe(true);
    expect(isInputReadFailure('INPUT: Error in reader: undefined behavior..')).toBe(true);
  });

  it('ほかの失敗、空の値は読み取りの失敗ではない', () => {
    expect(isInputReadFailure('変換の検証に合格しなかった：長さ')).toBe(false);
    expect(isInputReadFailure('avsw: corrupt packet in video')).toBe(false);
    expect(isInputReadFailure('')).toBe(false);
    expect(isInputReadFailure(null)).toBe(false);
    expect(isInputReadFailure(undefined)).toBe(false);
  });
});

describe('isGpuInputReadFailure', () => {
  it('NVDECで読んで止まった失敗はtrue（次の試行はCPUで読む）', () => {
    expect(
      isGpuInputReadFailure(
        'avcuvid: corrupt packet in video\nINPUT: Error in reader: undefined behavior..\nBreak in task INPUT',
      ),
    ).toBe(true);
  });

  it('CPU（avsw）で読んで止まった失敗はfalse（同じ読み方を繰り返さない）', () => {
    expect(
      isGpuInputReadFailure(
        'avsw: failed to send packet to video decoder: Invalid data found when processing input.\nINPUT: Error in reader: undefined behavior..',
      ),
    ).toBe(false);
    expect(isGpuInputReadFailure('avsw: corrupt packet in video\nINPUT: Error in reader')).toBe(
      false,
    );
  });

  it('読み取りの失敗でなければfalse', () => {
    expect(isGpuInputReadFailure('変換の検証に合格しなかった：長さ')).toBe(false);
    expect(isGpuInputReadFailure(null)).toBe(false);
  });
});

describe('暗号を解けていない録画', () => {
  it('復号なしの実測（14435、15739）は、ほぼすべてなので当てはまる', () => {
    expect(isUndecodedSource({ undecoded: 14435, media: 14520 })).toBe(true);
    expect(isUndecodedSource({ undecoded: 15739, media: 15800 })).toBe(true);
  });

  it('復号ありの実測（15〜20）と、受信の乱れの数百個は当てはまらない', () => {
    expect(isUndecodedSource({ undecoded: 15, media: 14520 })).toBe(false);
    expect(isUndecodedSource({ undecoded: 20, media: 14520 })).toBe(false);
    expect(isUndecodedSource({ undecoded: 400, media: 14520 })).toBe(false);
  });

  it('境目は過半。途中だけ解けなかった（半分未満）録画は、変換に進める', () => {
    expect(isUndecodedSource({ undecoded: 7260, media: 14520 })).toBe(true);
    expect(isUndecodedSource({ undecoded: 7259, media: 14520 })).toBe(false);
    expect(isUndecodedSource({ undecoded: 3000, media: 14520 })).toBe(false);
  });

  it('先頭の数が少なすぎる録画（数秒、または映像も音声もない）は判定しない', () => {
    expect(isUndecodedSource({ undecoded: 40, media: 40 })).toBe(false);
    expect(isUndecodedSource({ undecoded: 0, media: 0 })).toBe(false);
    expect(isUndecodedSource({ undecoded: 100, media: 100 })).toBe(true);
  });

  it('元の再生時間を読めない（終わりが暗号のまま）なら、半分未満でも当てはまる', () => {
    expect(isUndecodedSource({ undecoded: 3000, media: 14520, durationSec: null })).toBe(true);
    expect(isUndecodedSource({ undecoded: 100, media: 14520, durationSec: null })).toBe(true);
    // 録り始めの鍵待ちの数個では当てはまらない。再生時間を読めていれば、割合で決める
    expect(isUndecodedSource({ undecoded: 20, media: 14520, durationSec: null })).toBe(false);
    expect(isUndecodedSource({ undecoded: 3000, media: 14520, durationSec: 300 })).toBe(false);
  });

  it('失敗の文から見分ける', () => {
    expect(isUndecodedFailure(`${UNDECODED_SOURCE_REASON}（14435 / 14520）`)).toBe(true);
    expect(isUndecodedFailure('変換の検証に合格しなかった：長さ')).toBe(false);
    expect(isUndecodedFailure(null)).toBe(false);
    expect(isUndecodedFailure(undefined)).toBe(false);
  });
});
