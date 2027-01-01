import { afterEach, describe, expect, it, vi } from 'vitest';
import { resourceTimings } from './player-timing';

const entry = (name: string, startTime: number, extra: Record<string, unknown> = {}) => ({
  name,
  startTime,
  requestStart: startTime + 5,
  responseStart: startTime + 20,
  responseEnd: startTime + 120,
  transferSize: 5000,
  encodedBodySize: 12500,
  serverTiming: [{ name: 'total', duration: 7.4 }],
  ...extra,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('resourceTimings', () => {
  it('再生の要求だけを、操作からのミリ秒で並べる', () => {
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
      entry('https://mirune.test/api/playback/sessions/s1/seg-1.m4s', 1100),
      entry('https://mirune.test/api/programs', 1200),
      entry('https://mirune.test/api/playback/sessions/s1/old.m4s', 500),
    ] as unknown as PerformanceEntryList);
    const timings = resourceTimings(1000);
    expect(timings).toEqual([
      {
        file: 'seg-1.m4s',
        startMs: 100,
        waitMs: 15,
        endMs: 220,
        transferMs: 100,
        bytes: 5000,
        kbps: 1000,
        serverMs: 7,
      },
    ]);
  });

  it('Server-Timingがなければserver Msはnull。転送が0でも速さを割り算で壊さない', () => {
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
      entry('https://mirune.test/api/playback/x.m3u8', 10, {
        serverTiming: [],
        responseEnd: 30,
        responseStart: 30,
      }),
    ] as unknown as PerformanceEntryList);
    const [timing] = resourceTimings(0);
    expect(timing?.serverMs).toBeNull();
    expect(timing?.transferMs).toBe(1);
  });
});
