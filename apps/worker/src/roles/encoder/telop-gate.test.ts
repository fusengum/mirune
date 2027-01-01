import { describe, expect, it } from 'vitest';
import { type TelopGateInput, telopBlock } from './telop-gate';

const base: TelopGateInput = {
  now: new Date('2026-01-01T03:00:00Z'),
  draining: false,
  transcodes: 0,
  convertWaiting: 0,
  urgentWaiting: 0,
  converting: 0,
  gpuRoom: false,
  windowStart: null,
  windowEnd: null,
  transcribing: 0,
  bothRoom: false,
};

describe('telopBlock', () => {
  it('何もなければ始められる', () => {
    expect(telopBlock(base)).toBeNull();
  });

  it('文字起こしの5つの理由と同じ理由で止まる', () => {
    expect(telopBlock({ ...base, draining: true })).toBe('draining');
    expect(telopBlock({ ...base, transcodes: 1 })).toBe('viewing');
    expect(telopBlock({ ...base, convertWaiting: 1 })).toBe('convert_waiting');
    expect(telopBlock({ ...base, converting: 1 })).toBe('converting');
    expect(telopBlock({ ...base, windowStart: 2, windowEnd: 6 })).toBe('window');
  });

  it('文字起こしと同時にGPUに載るなら、文字起こしを待たない', () => {
    expect(telopBlock({ ...base, transcribing: 1, bothRoom: true })).toBeNull();
  });

  it('文字起こしがあれば止まる。ほかの理由があればそちらが先', () => {
    expect(telopBlock({ ...base, transcribing: 1 })).toBe('transcribing');
    expect(telopBlock({ ...base, transcribing: 1, draining: true })).toBe('draining');
  });
});
