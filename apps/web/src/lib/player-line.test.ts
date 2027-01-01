import { describe, expect, it } from 'vitest';
import {
  barOriginSec,
  clampPartStart,
  partEndSec,
  partOf,
  partShiftSec,
  rangesToLine,
  startPoint,
} from './player-line';
import { moveBy, toLineSec, type TimelinePart, type WatchTimeline } from './watch-timeline';

function makePart(key: string, startSec: number, durationSec: number, trimHeadSec = 0) {
  return {
    key,
    startSec,
    durationSec,
    trimHeadSec,
    broadcast: null,
    converted: { mediaId: 1, recording: false, expiresAt: null, stored: null },
    cm: null,
  } satisfies TimelinePart;
}

function makeTimeline(parts: TimelinePart[], gaps: WatchTimeline['gaps'] = []): WatchTimeline {
  const last = parts[parts.length - 1];
  return {
    parts,
    gaps,
    totalSec: last === undefined ? 0 : last.startSec + last.durationSec,
    offsetMs: 0,
    recording: false,
  };
}

// 録画が1つ：線の秒と録画の秒は同じ
const single = makeTimeline([makePart('a', 0, 3600)]);
// 2つに分かれて、2つ目は 20:00 から。前の録画と5秒重なって、その頭を切っている
const split = makeTimeline(
  [makePart('a', 0, 1200), makePart('b', 1500, 2000, 5)],
  [{ startSec: 1200, endSec: 1500 }],
);

describe('録画が1つの線：何も変えない', () => {
  const part = partOf(single, 0);

  it('差は0、終わりは録画の長さ', () => {
    expect(partShiftSec(part)).toBe(0);
    expect(partEndSec(part)).toBe(3600);
  });

  it('始める位置：線の秒がそのまま録画の秒', () => {
    expect(startPoint(single, 0)).toEqual({ partIndex: 0, partSec: 0 });
    expect(startPoint(single, 754)).toEqual({ partIndex: 0, partSec: 754 });
  });

  it('始める位置の丸め：頭と、終わりの1秒手前', () => {
    expect(clampPartStart(part, -5)).toBe(0);
    expect(clampPartStart(part, 9999)).toBe(3599);
    expect(clampPartStart(part, 120)).toBe(120);
  });

  it('範囲、バーの起点、録画の秒→線の秒はそのまま', () => {
    expect(rangesToLine(part, [{ start: 10, end: 20 }])).toEqual([{ start: 10, end: 20 }]);
    expect(barOriginSec(part, 0)).toBe(0);
    expect(barOriginSec(part, 300)).toBe(300);
    expect(toLineSec(single, 0, 42)).toBe(42);
  });

  it('30秒の移動は、今の相対移動と同じ（頭と全長に丸まる）', () => {
    expect(moveBy(single, 100, 30)).toBe(130);
    expect(moveBy(single, 10, -30)).toBe(0);
    expect(moveBy(single, 3590, 30)).toBe(3600);
  });
});

describe('startSecとtrimHeadSecが0でない線', () => {
  const second = partOf(split, 1);

  it('差は 頭 − 切った分、終わりは切った分を足す', () => {
    expect(partShiftSec(second)).toBe(1495);
    expect(partEndSec(second)).toBe(2005);
  });

  it('線の秒 → 録画と録画の秒', () => {
    expect(startPoint(split, 600)).toEqual({ partIndex: 0, partSec: 600 });
    // 2つ目の頭（線の1500秒）は、録画の5秒（切った分）
    expect(startPoint(split, 1500)).toEqual({ partIndex: 1, partSec: 5 });
    expect(startPoint(split, 1600)).toEqual({ partIndex: 1, partSec: 105 });
  });

  it('録画がない区間は、次の録画の頭から', () => {
    expect(startPoint(split, 1300)).toEqual({ partIndex: 1, partSec: 5 });
  });

  it('全長以上は、最後の録画の終わり（録画の秒）', () => {
    expect(startPoint(split, 99_999)).toEqual({ partIndex: 1, partSec: 2005 });
  });

  it('録画の秒 → 線の秒（行って戻ると同じ）', () => {
    expect(toLineSec(split, 1, 105)).toBe(1600);
    const at = startPoint(split, 1777);
    expect(toLineSec(split, at.partIndex, at.partSec)).toBe(1777);
  });

  it('始める位置は、切った頭より手前にならず、終わりの1秒手前まで', () => {
    expect(clampPartStart(second, 0)).toBe(5);
    expect(clampPartStart(second, 100)).toBe(100);
    expect(clampPartStart(second, 5000)).toBe(2004);
  });

  it('範囲は録画の頭を足して描く', () => {
    expect(rangesToLine(second, [{ start: 5, end: 65 }])).toEqual([{ start: 1500, end: 1560 }]);
  });

  it('バーの起点は、前の録画の範囲まで食い込まない', () => {
    // セッションの0秒が録画の0秒（切った頭の手前）でも、録画の頭（線の1500秒）から塗る
    expect(barOriginSec(second, 0)).toBe(1500);
    expect(barOriginSec(second, 105)).toBe(1600);
  });

  it('30秒の移動は録れている時間だけを数える', () => {
    // 2つ目の頭から5秒の位置（線の1505秒）で30秒戻ると、1つ目の終わりの25秒手前
    expect(moveBy(split, 1505, -30)).toBe(1175);
  });
});
