import { describe, expect, it } from 'vitest';
import {
  clampTarget,
  decideSeek,
  decideSessionSeek,
  formatPlayTime,
  fraction,
  isComplete,
  nextSpeed,
  pendingResolved,
  rangesEnd,
  rangesToList,
  relativeTarget,
  secondsAt,
  speedLabel,
  TOUCH_SCRUB_START_PX,
  touchScrubStarted,
} from './player-seek';

const timeRanges = (list: [number, number][]) => ({
  length: list.length,
  start: (i: number) => list[i]![0],
  end: (i: number) => list[i]![1],
});

describe('rangesToList / rangesEnd', () => {
  it('ブラウザのTimeRangesを配列にし、先の端を返す', () => {
    const list = rangesToList(
      timeRanges([
        [0, 120],
        [300, 360],
      ]),
    );
    expect(list).toEqual([
      { start: 0, end: 120 },
      { start: 300, end: 360 },
    ]);
    expect(rangesEnd(list, 3600)).toBe(360);
  });

  it('空なら0、全長を超える分は切る', () => {
    expect(rangesEnd([], 3600)).toBe(0);
    expect(rangesEnd([{ start: 0, end: 3700 }], 3600)).toBe(3600);
  });

  it('Infinityや逆転した範囲は捨てる', () => {
    expect(
      rangesToList(
        timeRanges([
          [0, Infinity],
          [10, 5],
        ]),
      ),
    ).toEqual([]);
  });
});

describe('clampTarget', () => {
  it('0以上、全長の少し手前までに収める', () => {
    expect(clampTarget(-5, 3600)).toBe(0);
    expect(clampTarget(100, 3600)).toBe(100);
    expect(clampTarget(3600, 3600)).toBe(3599);
    expect(clampTarget(NaN, 3600)).toBe(0);
  });
});

describe('decideSeek', () => {
  const making = { totalSec: 3600, availableSec: 600 };

  it('見られる範囲の中なら、すぐ移動する', () => {
    expect(decideSeek(100, making)).toEqual({ kind: 'now', to: 100 });
    expect(decideSeek(599, making)).toEqual({ kind: 'now', to: 599 });
  });

  it('見られる範囲のぎりぎりや先は保留にする', () => {
    expect(decideSeek(599.5, making)).toEqual({ kind: 'pending', to: 599.5 });
    expect(decideSeek(1800, making)).toEqual({ kind: 'pending', to: 1800 });
  });

  it('作り終わっていれば、全長の中のどこへでも移動する', () => {
    const done = { totalSec: 3600, availableSec: 3600 };
    expect(decideSeek(1800, done)).toEqual({ kind: 'now', to: 1800 });
    expect(decideSeek(3650, done)).toEqual({ kind: 'now', to: 3599 });
  });

  it('プレイリストが閉じたと分かっていて、できた分が全長より短ければ、できた分の中へ収める', () => {
    const short = { totalSec: 3600, availableSec: 3000, complete: true };
    expect(decideSeek(3500, short)).toEqual({ kind: 'now', to: 2999 });
  });
});

describe('isComplete / pendingResolved', () => {
  it('全長の1秒手前まで来たら作り終わったとみなす', () => {
    expect(isComplete({ totalSec: 3600, availableSec: 3599 })).toBe(true);
    expect(isComplete({ totalSec: 3600, availableSec: 3598 })).toBe(false);
    expect(isComplete({ totalSec: 3600, availableSec: 10, complete: true })).toBe(true);
  });

  it('保留中の移動は、見られる範囲がそこまで伸びたら実行できる', () => {
    expect(pendingResolved(1800, { totalSec: 3600, availableSec: 1700 })).toBe(false);
    expect(pendingResolved(1800, { totalSec: 3600, availableSec: 1801 })).toBe(true);
  });
});

describe('relativeTarget / fraction / secondsAt', () => {
  it('30秒の移動は0と全長の手前で止まる', () => {
    expect(relativeTarget(10, -30, 3600)).toBe(0);
    expect(relativeTarget(100, 30, 3600)).toBe(130);
    expect(relativeTarget(3590, 30, 3600)).toBe(3599);
  });

  it('割合と秒を行き来できる', () => {
    expect(fraction(900, 3600)).toBe(0.25);
    expect(fraction(5000, 3600)).toBe(1);
    expect(fraction(10, 0)).toBe(0);
    expect(secondsAt(0.5, 3600)).toBe(1800);
    expect(secondsAt(1.5, 3600)).toBe(3599);
  });
});

describe('formatPlayTime', () => {
  it('1時間未満の番組は 分:秒', () => {
    expect(formatPlayTime(0, 1800)).toBe('0:00');
    expect(formatPlayTime(754.9, 1800)).toBe('12:34');
    expect(formatPlayTime(1800, 1800)).toBe('30:00');
  });

  it('1時間以上の番組は 時:分:秒 にそろえる', () => {
    expect(formatPlayTime(0, 5400)).toBe('0:00:00');
    expect(formatPlayTime(3723, 5400)).toBe('1:02:03');
  });

  it('負の値やNaNは0にする', () => {
    expect(formatPlayTime(-3, 60)).toBe('0:00');
    expect(formatPlayTime(NaN, 60)).toBe('0:00');
  });
});

describe('速度', () => {
  it('1.0 → 1.25 → 1.5 → 2.0 → 1.0と巡る', () => {
    expect(nextSpeed(1)).toBe(1.25);
    expect(nextSpeed(1.25)).toBe(1.5);
    expect(nextSpeed(1.5)).toBe(2);
    expect(nextSpeed(2)).toBe(1);
    expect(nextSpeed(3)).toBe(1);
  });

  it('表示は1.0x、1.25x、1.5x、2.0x', () => {
    expect([1, 1.25, 1.5, 2].map(speedLabel)).toEqual(['1.0x', '1.25x', '1.5x', '2.0x']);
  });
});

describe('decideSessionSeek（途中から始めたセッション）', () => {
  const total = 1800;
  const availability = (availableSec: number, complete?: boolean) => ({
    totalSec: total,
    availableSec,
    complete,
  });
  // 600秒から始めたセッションが、700秒まで作れている
  const window = { originSec: 600, readableSec: null };

  it('作れている範囲の中は、そのまま移動する', () => {
    expect(decideSessionSeek(650, availability(700), window)).toEqual({ kind: 'now', to: 650 });
  });

  it('セッションの始まりより手前は、始め直す。1秒以内なら始まりに寄せる', () => {
    expect(decideSessionSeek(300, availability(700), window)).toEqual({ kind: 'restart', to: 300 });
    expect(decideSessionSeek(599.5, availability(700), window)).toEqual({ kind: 'now', to: 600 });
  });

  it('近い先は待つ（保留）。遠い先は、元の記録にあれば始め直す', () => {
    expect(decideSessionSeek(720, availability(700), window)).toEqual({ kind: 'pending', to: 720 });
    expect(decideSessionSeek(1500, availability(700), window)).toEqual({
      kind: 'restart',
      to: 1500,
    });
  });

  it('録画中で、まだ録画していない位置は、録画できている端の手前（5秒）に寄せる', () => {
    const live = { originSec: 0, readableSec: 1000 };
    // 遠い先：寄せた位置から始め直す（寄せないと、録画が届くまで保留のまま止まる）
    expect(decideSessionSeek(1400, availability(100), live)).toEqual({
      kind: 'restart',
      to: 995,
      atLiveEdge: true,
    });
    expect(decideSessionSeek(1799, availability(100), live)).toEqual({
      kind: 'restart',
      to: 995,
      atLiveEdge: true,
    });
    expect(decideSessionSeek(998, availability(100), live)).toEqual({
      kind: 'restart',
      to: 995,
      atLiveEdge: true,
    });
    // 近い先：寄せた位置まで作れるのを待つ
    expect(decideSessionSeek(1400, availability(980), live)).toEqual({
      kind: 'pending',
      to: 995,
      atLiveEdge: true,
    });
    // 作れている範囲の中：寄せた位置へすぐ移動する
    expect(decideSessionSeek(1400, availability(997), live)).toEqual({
      kind: 'now',
      to: 995,
      atLiveEdge: true,
    });
    // 録画できている範囲の中はそのまま移る
    expect(decideSessionSeek(900, availability(100), live)).toEqual({ kind: 'restart', to: 900 });
    expect(decideSessionSeek(50, availability(100), live)).toEqual({ kind: 'now', to: 50 });
  });

  it('録画中で、録画できている端がセッションの始まりより手前なら、始まりに寄せる', () => {
    expect(
      decideSessionSeek(1400, availability(800), { originSec: 700, readableSec: 702 }),
    ).toEqual({ kind: 'now', to: 700, atLiveEdge: true });
  });

  it('作り終わったセッションは、範囲の中へ収めて移動する（decideSeekと同じ）', () => {
    expect(decideSessionSeek(1700, availability(1790, true), window)).toEqual({
      kind: 'now',
      to: 1700,
    });
  });

  it('先頭から始めたセッション（origin 0）の手前への移動は、普通の移動', () => {
    expect(decideSessionSeek(30, availability(400), { originSec: 0, readableSec: null })).toEqual({
      kind: 'now',
      to: 30,
    });
  });
});

describe('touchScrubStarted', () => {
  it('横に動かさずに離したタップは、つまんだとみなさない', () => {
    expect(touchScrubStarted(100, 100)).toBe(false);
    expect(touchScrubStarted(100, 100 + TOUCH_SCRUB_START_PX - 1)).toBe(false);
  });
  it('横にしきい値まで動かしたら、つまんだとみなす（左右どちらでも）', () => {
    expect(touchScrubStarted(100, 100 + TOUCH_SCRUB_START_PX)).toBe(true);
    expect(touchScrubStarted(100, 100 - TOUCH_SCRUB_START_PX)).toBe(true);
  });
});
