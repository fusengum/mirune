import { describe, expect, it } from 'vitest';
import { STREAM_QUALITY, chooseStreamCodec, streamQualityOf } from './stream-quality';
import { resolutions } from './resolution';

describe('STREAM_QUALITY', () => {
  it('H.264の上限は、1080p 5Mbps、720p 3Mbps、480p 1.5Mbps', () => {
    expect(streamQualityOf('h264', '1080p')?.maxrateKbps).toBe(5000);
    expect(streamQualityOf('h264', '720p')?.maxrateKbps).toBe(3000);
    expect(streamQualityOf('h264', '480p')?.maxrateKbps).toBe(1500);
  });

  it('HEVCは同じ解像度でH.264より低く、バッファは上限の約2秒分', () => {
    for (const resolution of ['1080p', '720p', '480p'] as const) {
      const h264 = streamQualityOf('h264', resolution);
      const hevc = streamQualityOf('hevc', resolution);
      expect(hevc?.maxrateKbps).toBeLessThan(h264?.maxrateKbps ?? 0);
      for (const q of [h264, hevc]) expect(q?.bufsizeKbps).toBe((q?.maxrateKbps ?? 0) * 2);
    }
  });

  it('すべての解像度の項目がある', () => {
    for (const codec of ['h264', 'hevc'] as const) {
      expect(Object.keys(STREAM_QUALITY[codec]).sort()).toEqual([...resolutions].sort());
    }
  });
});

describe('chooseStreamCodec', () => {
  it('HEVCを再生できればそれ、できなければH.264', () => {
    expect(chooseStreamCodec(['hevc', 'h264'])).toBe('hevc');
    expect(chooseStreamCodec(['h264'])).toBe('h264');
    expect(chooseStreamCodec([])).toBe('h264');
  });

  it('streamerがHEVCを止めているときは、常にH.264', () => {
    expect(chooseStreamCodec(['hevc', 'h264'], false)).toBe('h264');
  });
});
