import { describe, expect, it } from 'vitest';
import { type TranscribeGateInput, transcribeBlock } from './transcribe-gate';

// 日本時間の12時（UTCの3時）
const noon = new Date('2026-01-01T03:00:00Z');
const base: TranscribeGateInput = {
  now: noon,
  draining: false,
  transcodes: 0,
  convertWaiting: 0,
  urgentWaiting: 0,
  converting: 0,
  gpuRoom: false,
  windowStart: null,
  windowEnd: null,
};

describe('transcribeBlock', () => {
  it('何もなければ始められる', () => {
    expect(transcribeBlock(base)).toBeNull();
  });

  it('理由ごとに止まる', () => {
    expect(transcribeBlock({ ...base, draining: true })).toBe('draining');
    expect(transcribeBlock({ ...base, transcodes: 1 })).toBe('viewing');
    expect(transcribeBlock({ ...base, convertWaiting: 1 })).toBe('convert_waiting');
    expect(transcribeBlock({ ...base, converting: 1 })).toBe('converting');
  });

  it('GPUのメモリに余裕があれば、変換があっても止まらない。ほかの理由と、急ぎの変換では止まる', () => {
    const room = { ...base, gpuRoom: true, convertWaiting: 2, converting: 1 };
    expect(transcribeBlock(room)).toBeNull();
    expect(transcribeBlock({ ...room, urgentWaiting: 1 })).toBe('convert_waiting');
    expect(transcribeBlock({ ...room, transcodes: 1 })).toBe('viewing');
    expect(transcribeBlock({ ...room, draining: true })).toBe('draining');
    expect(transcribeBlock({ ...room, windowStart: 2, windowEnd: 6 })).toBe('window');
  });

  it('時間帯の内は始め、外は止まる', () => {
    expect(transcribeBlock({ ...base, windowStart: 2, windowEnd: 6 })).toBe('window');
    expect(transcribeBlock({ ...base, windowStart: 10, windowEnd: 14 })).toBeNull();
    // 日をまたぐ時間帯
    expect(transcribeBlock({ ...base, windowStart: 22, windowEnd: 13 })).toBeNull();
  });

  it('複数あれば、表の上の理由を返す', () => {
    const outside = { windowStart: 2, windowEnd: 6 };
    expect(
      transcribeBlock({ ...base, ...outside, draining: true, transcodes: 2, converting: 1 }),
    ).toBe('draining');
    expect(transcribeBlock({ ...base, ...outside, convertWaiting: 3, converting: 1 })).toBe(
      'convert_waiting',
    );
  });
});
