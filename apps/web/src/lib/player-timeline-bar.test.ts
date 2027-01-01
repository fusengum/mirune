import { describe, expect, it } from 'vitest';
import { barMaskStyle, gapIndexAt, timelineBarLayout } from './player-timeline-bar';
import { type TimelinePartInput, buildWatchTimeline } from './watch-timeline';

// 21:00〜22:00（60分）の番組。21:00 は UTC 12:00 ではなくローカル時刻の差を避けるため、文の時刻は固定しない
const START = new Date('2026-11-05T12:00:00Z');
const PROGRAM = {
  startAt: START,
  endAt: new Date(START.getTime() + 3600_000),
  durationMs: 3600_000,
};
const at = (sec: number) => new Date(START.getTime() + sec * 1000);

function part(key: string, fromSec: number, durSec: number, id: number): TimelinePartInput {
  return {
    key,
    recordedFrom: at(fromSec),
    recordedTo: at(fromSec + durSec),
    broadcast: null,
    converted: { mediaId: id, durationMs: durSec * 1000 },
    cm: null,
  };
}

function build(inputs: TimelinePartInput[]) {
  const timeline = buildWatchTimeline(inputs, PROGRAM);
  if (timeline === null) throw new Error('線ができない');
  return timeline;
}

describe('timelineBarLayout', () => {
  it('録画が1つなら何も描かない', () => {
    const layout = timelineBarLayout(build([part('a', 0, 3600, 1)]), START);
    expect(layout).toEqual({ gaps: [], mask: null });
  });

  it('録画がない区間を百分率で返し、吹き出しの文を付ける', () => {
    // 14:00〜16:00（840〜960秒）が空く。全長3600秒
    const layout = timelineBarLayout(build([part('a', 0, 840, 1), part('b', 960, 2640, 2)]), START);
    expect(layout.gaps).toHaveLength(1);
    const gap = layout.gaps[0];
    expect(gap?.left).toBeCloseTo(23.333, 2);
    expect(gap?.width).toBeCloseTo(3.333, 2);
    expect(gap?.label).toMatch(/^録画がない区間（\d{1,2}:\d{2}〜\d{1,2}:\d{2}）$/);
    expect(layout.mask).toContain('transparent 23.333%');
    // 幅が6pxに満たない区間は6pxで描く
    expect(layout.mask).toContain('calc(23.333% + 6px * var(--ui-scale))');
  });

  it('2秒未満の空きと接している録画は、区間にせず切れ目を入れる', () => {
    const layout = timelineBarLayout(
      build([part('a', 0, 1800, 1), part('b', 1801, 1799, 2)]),
      START,
    );
    expect(layout.gaps).toEqual([]);
    expect(layout.mask).toContain('var(--cm-gap)');
    expect(layout.mask).toContain('50.014%');
  });

  it('区間と切れ目は頭の早い順に並ぶ', () => {
    const layout = timelineBarLayout(
      build([part('a', 0, 600, 1), part('b', 600, 600, 2), part('c', 1800, 1800, 3)]),
      START,
    );
    const first = layout.mask?.indexOf('16.667%') ?? -1;
    const second = layout.mask?.indexOf('33.333%') ?? -1;
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
  });
});

describe('gapIndexAt', () => {
  const gaps = [{ startSec: 100, endSec: 160 }];
  it('頭を含み、終わりは含まない', () => {
    expect(gapIndexAt(gaps, 99)).toBe(-1);
    expect(gapIndexAt(gaps, 100)).toBe(0);
    expect(gapIndexAt(gaps, 159.9)).toBe(0);
    expect(gapIndexAt(gaps, 160)).toBe(-1);
  });
});

describe('barMaskStyle', () => {
  it('マスクがなければundefined、あれば重ねてすべてを通る部分だけ見せる', () => {
    expect(barMaskStyle([null, null])).toBeUndefined();
    const style = barMaskStyle(['a', null, 'b']);
    expect(style?.maskImage).toBe('a, b');
    expect(style?.maskComposite).toBe('intersect');
  });
});
