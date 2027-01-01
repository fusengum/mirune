import { describe, expect, it } from 'vitest';
import {
  CM_NATURAL_STEP_SEC,
  CM_PREV_AT_START_SEC,
  cmBarLayout,
  decideAutoSkip,
  isSuppressed,
  keepSkipDone,
  skipButtonSegment,
  skippableSegmentAt,
  skipTargetSec,
} from './player-cm';

// 番組 0〜60秒、CM 60〜105秒、番組 105〜165秒、CM 165〜180秒
const segments = [
  { startSec: 60, endSec: 105 },
  { startSec: 165, endSec: 180 },
];

describe('skippableSegmentAt（区間に入ったときの「スキップ」）', () => {
  it('区間の頭から終わりの1秒手前まで', () => {
    expect(skippableSegmentAt(segments, 60)).toBe(0);
    expect(skippableSegmentAt(segments, 80)).toBe(0);
    expect(skippableSegmentAt(segments, 103.99)).toBe(0);
    expect(skippableSegmentAt(segments, 170)).toBe(1);
  });

  it('区間の前、終わりの1秒手前より後、区間の外はnull', () => {
    expect(skippableSegmentAt(segments, 59.9)).toBeNull();
    expect(skippableSegmentAt(segments, 104)).toBeNull();
    expect(skippableSegmentAt(segments, 104.5)).toBeNull();
    expect(skippableSegmentAt(segments, 120)).toBeNull();
    expect(skippableSegmentAt([], 80)).toBeNull();
    expect(skippableSegmentAt(segments, Number.NaN)).toBeNull();
  });
});

describe('skipTargetSec', () => {
  it('区間の終わりの0.5秒手前', () => {
    expect(skipTargetSec({ startSec: 60, endSec: 105 })).toBe(104.5);
  });

  it('区間が短くても頭より前にはしない', () => {
    expect(skipTargetSec({ startSec: 10, endSec: 10.2 })).toBe(10);
  });
});

describe('skipButtonSegment・keepSkipDone（とばしたあと）', () => {
  it('とばした区間では、移った先が終わりの1秒より手前でも「スキップ」を出し直さない', () => {
    // DRは移る仕組みのずれで、頼んだ位置より手前に着くことがある
    expect(skipButtonSegment(segments, 103.6, null)).toBe(0);
    expect(skipButtonSegment(segments, 103.6, 0)).toBeNull();
    expect(keepSkipDone(segments, 103.6, 0)).toBe(0);
  });

  it('区間から出たら覚えを忘れる。次の区間では出す', () => {
    expect(keepSkipDone(segments, 104.8, 0)).toBe(0);
    expect(keepSkipDone(segments, 106.1, 0)).toBeNull();
    expect(keepSkipDone(segments, 59, 0)).toBeNull();
    expect(skipButtonSegment(segments, 170, 0)).toBe(1);
  });

  it('覚えがない・区間がないときはnull', () => {
    expect(keepSkipDone(segments, 80, null)).toBeNull();
    expect(keepSkipDone([], 80, 0)).toBeNull();
  });
});

describe('decideAutoSkip（越えたときだけ自動でとばす）', () => {
  const base = { enabled: true, segments, suppressedStarts: [] as number[] };

  it('再生が進んで区間の頭を越えたら、終わりの0.5秒手前へ', () => {
    expect(decideAutoSkip({ ...base, prevSec: 59.8, nowSec: 60.05 })).toEqual({
      index: 0,
      targetSec: 104.5,
    });
    expect(decideAutoSkip({ ...base, prevSec: 164.9, nowSec: 165.4 })).toEqual({
      index: 1,
      targetSec: 179.5,
    });
  });

  it('オフのときはとばさない', () => {
    expect(decideAutoSkip({ ...base, enabled: false, prevSec: 59.8, nowSec: 60.05 })).toBeNull();
  });

  it('区間の中へ移動したとき（直前の位置がない）はとばさない', () => {
    expect(decideAutoSkip({ ...base, prevSec: null, nowSec: 80 })).toBeNull();
  });

  it('区間の中で再生が進むだけではとばさない（続きから区間の中で始めたときも）', () => {
    expect(decideAutoSkip({ ...base, prevSec: 80, nowSec: 80.25 })).toBeNull();
  });

  it('大きく先へ・後ろへの移動は、頭をまたいでもとばさない', () => {
    expect(
      decideAutoSkip({ ...base, prevSec: 50, nowSec: 50 + CM_NATURAL_STEP_SEC + 11 }),
    ).toBeNull();
    expect(decideAutoSkip({ ...base, prevSec: 120, nowSec: 70 })).toBeNull();
  });

  it('頭を越えた先が終わりの1秒手前より後なら、とばさない（もう区間を出るところ）', () => {
    const short = [{ startSec: 60, endSec: 61.2 }];
    expect(decideAutoSkip({ ...base, segments: short, prevSec: 59.9, nowSec: 60.3 })).toBeNull();
  });

  it('「始めから」の0秒が区間の中なら、とばす', () => {
    const fromZero = [{ startSec: 0, endSec: 30 }];
    expect(
      decideAutoSkip({ ...base, segments: fromZero, prevSec: CM_PREV_AT_START_SEC, nowSec: 0 }),
    ).toEqual({ index: 0, targetSec: 29.5 });
    expect(
      decideAutoSkip({ ...base, segments: fromZero, prevSec: CM_PREV_AT_START_SEC, nowSec: 0.25 }),
    ).toEqual({ index: 0, targetSec: 29.5 });
  });

  it('「戻る」のあとは、その区間を自動でとばさない（ほかの区間はとばす）', () => {
    const suppressedStarts = [60];
    expect(decideAutoSkip({ ...base, suppressedStarts, prevSec: 59.8, nowSec: 60.05 })).toBeNull();
    expect(decideAutoSkip({ ...base, suppressedStarts, prevSec: 164.9, nowSec: 165.2 })).toEqual({
      index: 1,
      targetSec: 179.5,
    });
  });
});

describe('isSuppressed', () => {
  it('DRと変換済みの原点の差（2秒以内）は同じ区間とみなす', () => {
    expect(isSuppressed({ startSec: 60.567, endSec: 105 }, [60])).toBe(true);
    expect(isSuppressed({ startSec: 63, endSec: 105 }, [60])).toBe(false);
    expect(isSuppressed({ startSec: 60, endSec: 105 }, [])).toBe(false);
  });
});

describe('cmBarLayout（シークバーのCMの表示）', () => {
  it('区間を百分率で塗り、再生した範囲に重なる幅を出す', () => {
    const layout = cmBarLayout(segments, 200, { fromSec: 0, toSec: 80 });
    expect(layout.bands).toEqual([
      { left: 30, width: 22.5, playedWidth: 10 },
      { left: 82.5, width: 7.5, playedWidth: 0 },
    ]);
  });

  it('区間を過ぎていれば区間の幅すべてが再生済み。セッションの0秒より前は再生した範囲に入れない', () => {
    expect(cmBarLayout(segments, 200, { fromSec: 0, toSec: 190 }).bands[0]?.playedWidth).toBe(22.5);
    expect(cmBarLayout(segments, 200, { fromSec: 100, toSec: 190 }).bands[0]?.playedWidth).toBe(
      22.5,
    );
    expect(cmBarLayout(segments, 200, { fromSec: 120, toSec: 190 }).bands[0]?.playedWidth).toBe(0);
  });

  it('区間の両端の外側に切れ目を入れる', () => {
    const { mask } = cmBarLayout([{ startSec: 60, endSec: 105 }], 200, { fromSec: 0, toSec: 0 });
    expect(mask).toBe(
      'linear-gradient(to right, #000 calc(30% - var(--cm-gap)), transparent calc(30% - var(--cm-gap)) 30%, #000 30%, #000 52.5%, transparent 52.5% calc(52.5% + var(--cm-gap)), #000 calc(52.5% + var(--cm-gap)))',
    );
  });

  it('バーの両端（0秒、全長）には切れ目を入れない。全長より先は切る', () => {
    const layout = cmBarLayout(
      [
        { startSec: 0, endSec: 20 },
        { startSec: 190, endSec: 230 },
      ],
      200,
      { fromSec: 0, toSec: 0 },
    );
    expect(layout.bands).toEqual([
      { left: 0, width: 10, playedWidth: 0 },
      { left: 95, width: 5, playedWidth: 0 },
    ]);
    expect(layout.mask).not.toContain('0% -');
    expect(layout.mask).not.toContain('100%');
  });

  it('区間がない・全長が分からないときは何も塗らない', () => {
    expect(cmBarLayout([], 200, { fromSec: 0, toSec: 0 })).toEqual({ bands: [], mask: null });
    expect(cmBarLayout(segments, 0, { fromSec: 0, toSec: 0 })).toEqual({ bands: [], mask: null });
    expect(
      cmBarLayout([{ startSec: 250, endSec: 260 }], 200, { fromSec: 0, toSec: 0 }).bands,
    ).toEqual([]);
  });
});
