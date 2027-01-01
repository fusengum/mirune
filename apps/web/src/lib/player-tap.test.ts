import { describe, expect, it } from 'vitest';
import {
  DOUBLE_TAP_MS,
  INITIAL_TAP_STATE,
  TAP_CHAIN_MS,
  type Tap,
  expirePendingTap,
  onTap,
  tapSide,
} from './player-tap';

const tap = (at: number, x: number, y = 100): Tap => ({ at, x, y, width: 360 });

describe('tapSide', () => {
  it('左半分はleft、右半分と真ん中はright', () => {
    expect(tapSide(10, 360)).toBe('left');
    expect(tapSide(179, 360)).toBe('left');
    expect(tapSide(180, 360)).toBe('right');
    expect(tapSide(350, 360)).toBe('right');
  });
});

describe('onTap', () => {
  it('1回目のタップは待つ', () => {
    const { state, action } = onTap(INITIAL_TAP_STATE, tap(0, 50));
    expect(action).toEqual({ kind: 'wait' });
    expect(state.pending).toEqual(tap(0, 50));
    expect(state.chain).toBeNull();
  });

  it('300ミリ秒以内の2回目は、左なら10秒戻る、右なら10秒進む', () => {
    const first = onTap(INITIAL_TAP_STATE, tap(0, 50)).state;
    const left = onTap(first, tap(DOUBLE_TAP_MS, 60));
    expect(left.action).toEqual({ kind: 'seek', side: 'left', deltaSec: -10, shownSec: 10 });
    expect(left.state.pending).toBeNull();

    const firstRight = onTap(INITIAL_TAP_STATE, tap(0, 300)).state;
    const right = onTap(firstRight, tap(200, 310));
    expect(right.action).toEqual({ kind: 'seek', side: 'right', deltaSec: 10, shownSec: 10 });
  });

  it('遅い2回目や、離れた位置の2回目は、新しい1回目として待つ', () => {
    const first = onTap(INITIAL_TAP_STATE, tap(0, 50)).state;
    expect(onTap(first, tap(DOUBLE_TAP_MS + 1, 50)).action).toEqual({ kind: 'wait' });
    expect(onTap(first, tap(100, 50, 200)).action).toEqual({ kind: 'wait' });
  });

  it('時間切れにした1回目は、次のタップと組にならない', () => {
    const first = expirePendingTap(onTap(INITIAL_TAP_STATE, tap(0, 50)).state);
    expect(first.pending).toBeNull();
    expect(onTap(first, tap(100, 50)).action).toEqual({ kind: 'wait' });
  });

  it('ダブルタップのあと同じ側を続けてタップすると、1回ごとに10秒重ねる', () => {
    let state = onTap(INITIAL_TAP_STATE, tap(0, 300)).state;
    let result = onTap(state, tap(200, 300));
    state = result.state;
    result = onTap(state, tap(200 + TAP_CHAIN_MS, 290));
    expect(result.action).toEqual({ kind: 'seek', side: 'right', deltaSec: 10, shownSec: 20 });
    result = onTap(result.state, tap(200 + TAP_CHAIN_MS + 300, 310));
    expect(result.action).toEqual({ kind: 'seek', side: 'right', deltaSec: 10, shownSec: 30 });
  });

  it('重ねている途中で反対側をタップすると、その側で10秒から始める', () => {
    let state = onTap(INITIAL_TAP_STATE, tap(0, 300)).state;
    state = onTap(state, tap(200, 300)).state;
    const result = onTap(state, tap(500, 40));
    expect(result.action).toEqual({ kind: 'seek', side: 'left', deltaSec: -10, shownSec: 10 });
    expect(result.state.chain).toEqual({ side: 'left', count: 1, at: 500 });
  });

  it('重ねる間を過ぎたあとのタップは、ふつうの1回目に戻る', () => {
    let state = onTap(INITIAL_TAP_STATE, tap(0, 300)).state;
    state = onTap(state, tap(200, 300)).state;
    const result = onTap(state, tap(200 + TAP_CHAIN_MS + 1, 300));
    expect(result.action).toEqual({ kind: 'wait' });
    expect(result.state.chain).toBeNull();
  });
});
