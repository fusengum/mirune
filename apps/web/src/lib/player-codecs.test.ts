import { describe, expect, it } from 'vitest';
import { H264_MIME_TYPE, HEVC_MIME_TYPE, applyCompatibility, detectCodecs } from './player-codecs';

describe('detectCodecs', () => {
  it('hls.js（MSE）：HEVCの型を再生できればHEVCとH.264、できなければH.264のみ', () => {
    const base = { engine: 'hls.js', canPlayType: () => '' } as const;
    expect(detectCodecs({ ...base, isTypeSupported: (type) => type === HEVC_MIME_TYPE })).toEqual([
      'hevc',
      'h264',
    ]);
    expect(detectCodecs({ ...base, isTypeSupported: (type) => type === H264_MIME_TYPE })).toEqual([
      'h264',
    ]);
    expect(detectCodecs({ ...base, isTypeSupported: null })).toEqual(['h264']);
  });

  it('Safariのネイティブ：canPlayTypeが空でなければ（maybe・probably）再生できる', () => {
    const base = { engine: 'native', isTypeSupported: null } as const;
    expect(
      detectCodecs({ ...base, canPlayType: (type) => (type === HEVC_MIME_TYPE ? 'probably' : '') }),
    ).toEqual(['hevc', 'h264']);
    expect(detectCodecs({ ...base, canPlayType: () => 'maybe' })).toEqual(['hevc', 'h264']);
    expect(detectCodecs({ ...base, canPlayType: () => '' })).toEqual(['h264']);
  });

  it('hls.jsのときはcanPlayTypeを、nativeのときはisTypeSupportedを見ない', () => {
    expect(
      detectCodecs({
        engine: 'hls.js',
        isTypeSupported: () => false,
        canPlayType: () => 'probably',
      }),
    ).toEqual(['h264']);
    expect(
      detectCodecs({ engine: 'native', isTypeSupported: () => true, canPlayType: () => '' }),
    ).toEqual(['h264']);
  });

  it('型の文字列はfMP4のHEVC（hvc1）とH.264（avc1）', () => {
    expect(HEVC_MIME_TYPE).toContain('hvc1');
    expect(H264_MIME_TYPE).toContain('avc1');
  });
});

describe('applyCompatibility', () => {
  it('オフなら端末が再生できるコーデックのまま、オンならH.264のみ', () => {
    expect(applyCompatibility(['hevc', 'h264'], false)).toEqual(['hevc', 'h264']);
    expect(applyCompatibility(['hevc', 'h264'], true)).toEqual(['h264']);
    expect(applyCompatibility(['h264'], true)).toEqual(['h264']);
  });
});
