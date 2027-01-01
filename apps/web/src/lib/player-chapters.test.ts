import { describe, expect, it } from 'vitest';
import {
  CHAPTER_ARRIVE_SEC,
  CHAPTER_RESTART_SEC,
  chapterIndexAt,
  chapterPoints,
  chapterTargetSec,
  nextChapterSec,
  previousChapterSec,
  skippedSegmentFor,
} from './player-chapters';
import { CM_SKIP_LEAD_SEC } from './player-cm';

// 60分の番組：CM 0〜30秒、25:30〜27:30、40:00〜42:30、55:00〜56:30（撮影の架空の区間と同じ）
const TOTAL = 3600;
const segments = [
  { startSec: 0, endSec: 30 },
  { startSec: 1530, endSec: 1650 },
  { startSec: 2400, endSec: 2550 },
  { startSec: 3300, endSec: 3390 },
];
const off = { skipCmStarts: false };
const on = { skipCmStarts: true };

describe('chapterPoints（チャプターの区切り）', () => {
  it('番組の頭と、CMの区間の頭と終わり。0秒から始まるCMは、0秒をCMの頭とする', () => {
    expect(chapterPoints(segments, TOTAL, off)).toEqual([
      { sec: 0, kind: 'cmStart' },
      { sec: 30, kind: 'cmEnd' },
      { sec: 1530, kind: 'cmStart' },
      { sec: 1650, kind: 'cmEnd' },
      { sec: 2400, kind: 'cmStart' },
      { sec: 2550, kind: 'cmEnd' },
      { sec: 3300, kind: 'cmStart' },
      { sec: 3390, kind: 'cmEnd' },
    ]);
  });

  it('番組がCMで始まらなければ、0秒は番組の頭', () => {
    expect(chapterPoints([{ startSec: 600, endSec: 690 }], TOTAL, off)).toEqual([
      { sec: 0, kind: 'programStart' },
      { sec: 600, kind: 'cmStart' },
      { sec: 690, kind: 'cmEnd' },
    ]);
  });

  it('区間が並んでいなくても、秒の順にする', () => {
    const points = chapterPoints([...segments].reverse(), TOTAL, off);
    expect(points.map((p) => p.sec)).toEqual([0, 30, 1530, 1650, 2400, 2550, 3300, 3390]);
  });

  it('区間がない、録画の長さが分からないときは空', () => {
    expect(chapterPoints([], TOTAL, off)).toEqual([]);
    expect(chapterPoints(segments, 0, off)).toEqual([]);
    expect(chapterPoints(segments, Number.NaN, off)).toEqual([]);
  });

  it('「CMを自動でとばす」がオンなら、CMの頭を区切りにしない（0秒から始まるCMの頭も）', () => {
    expect(chapterPoints(segments, TOTAL, on)).toEqual([
      { sec: 30, kind: 'cmEnd' },
      { sec: 1650, kind: 'cmEnd' },
      { sec: 2550, kind: 'cmEnd' },
      { sec: 3390, kind: 'cmEnd' },
    ]);
    expect(chapterPoints([{ startSec: 600, endSec: 690 }], TOTAL, on)).toEqual([
      { sec: 0, kind: 'programStart' },
      { sec: 690, kind: 'cmEnd' },
    ]);
  });

  it('区間どうしの間（番組の部分）が5秒より短ければ、1つのCMとみなす', () => {
    const near = [
      { startSec: 600, endSec: 660 },
      { startSec: 663, endSec: 720 },
    ];
    expect(chapterPoints(near, TOTAL, off)).toEqual([
      { sec: 0, kind: 'programStart' },
      { sec: 600, kind: 'cmStart' },
      { sec: 720, kind: 'cmEnd' },
    ]);
    // 5秒以上あれば分ける
    const apart = [
      { startSec: 600, endSec: 660 },
      { startSec: 665, endSec: 720 },
    ];
    expect(chapterPoints(apart, TOTAL, off).map((p) => p.sec)).toEqual([0, 600, 660, 665, 720]);
  });

  it('CMが0秒の近く（5秒より前）から始まれば、0秒をCMの頭とし、CMの頭の区切りは作らない', () => {
    expect(chapterPoints([{ startSec: 2, endSec: 30 }], TOTAL, off)).toEqual([
      { sec: 0, kind: 'cmStart' },
      { sec: 30, kind: 'cmEnd' },
    ]);
  });

  it('短いCM（頭と終わりが5秒より近い）は、番組の続き（CMの終わり）を残す。0秒は残す', () => {
    expect(chapterPoints([{ startSec: 600, endSec: 603 }], TOTAL, off)).toEqual([
      { sec: 0, kind: 'programStart' },
      { sec: 603, kind: 'cmEnd' },
    ]);
    expect(chapterPoints([{ startSec: 0, endSec: 3 }], TOTAL, off)).toEqual([
      { sec: 0, kind: 'cmStart' },
    ]);
  });

  it('録画の終わりの5秒以内の区切りは使わない。録画の長さより先の区間は切る', () => {
    expect(chapterPoints([{ startSec: 3500, endSec: 3598 }], TOTAL, off)).toEqual([
      { sec: 0, kind: 'programStart' },
      { sec: 3500, kind: 'cmStart' },
    ]);
    expect(chapterPoints([{ startSec: 3500, endSec: 3700 }], TOTAL, off)).toEqual([
      { sec: 0, kind: 'programStart' },
      { sec: 3500, kind: 'cmStart' },
    ]);
    expect(chapterPoints([{ startSec: 3597, endSec: 3700 }], TOTAL, off)).toEqual([
      { sec: 0, kind: 'programStart' },
    ]);
    expect(chapterPoints([{ startSec: 3700, endSec: 3800 }], TOTAL, off)).toEqual([]);
  });
});

describe('chapterPoints（録画の頭。録画が分かれた番組）', () => {
  it('CMの区間がなくても、録画の頭を区切りにする（番組の頭と合わせて2つ）', () => {
    const points = chapterPoints([], TOTAL, { skipCmStarts: false, partStarts: [1200] });
    expect(points).toEqual([
      { sec: 0, kind: 'programStart' },
      { sec: 1200, kind: 'partStart' },
    ]);
    // 録画の頭へは区切りそのものへ移る（録画がない区間の先）
    expect(chapterTargetSec({ sec: 1200, kind: 'partStart' })).toBe(1200);
  });

  it('CMの区間と並べて、秒の順にする。「CMを自動でとばす」がオンでも録画の頭は残す', () => {
    const points = chapterPoints(segments, TOTAL, { skipCmStarts: true, partStarts: [1200] });
    expect(points.map((p) => [p.sec, p.kind])).toEqual([
      [30, 'cmEnd'],
      [1200, 'partStart'],
      [1650, 'cmEnd'],
      [2550, 'cmEnd'],
      [3390, 'cmEnd'],
    ]);
  });

  it('CMの終わりの近くにある録画の頭は、録画の頭を残す。録画の終わりの5秒以内は使わない', () => {
    const near = chapterPoints(segments, TOTAL, { skipCmStarts: false, partStarts: [1652, 3597] });
    expect(near.find((p) => p.kind === 'partStart')?.sec).toBe(1652);
    expect(near.some((p) => p.sec === 1650)).toBe(false);
    expect(near.some((p) => p.sec === 3597)).toBe(false);
  });

  it('次のチャプターで録画の頭へ、前のチャプターで録画の頭へ戻れる', () => {
    const points = chapterPoints([], TOTAL, { skipCmStarts: false, partStarts: [1200] });
    expect(nextChapterSec(points, 100)).toBe(1200);
    expect(nextChapterSec(points, 1300)).toBeNull();
    expect(previousChapterSec(points, 1300)).toBe(1200);
    expect(previousChapterSec(points, 1201)).toBe(0);
  });

  it('録画の頭がなければCMの区間のみ（CMの区間がなければ空）', () => {
    expect(chapterPoints([], TOTAL, off)).toEqual([]);
    expect(chapterPoints([], TOTAL, { skipCmStarts: false, partStarts: [] })).toEqual([]);
  });
});

describe('chapterTargetSec（移る位置）', () => {
  it('CMの終わりは0.5秒手前（「スキップ」と同じ）。それ以外は区切りそのもの', () => {
    expect(chapterTargetSec({ sec: 1650, kind: 'cmEnd' })).toBe(1650 - CM_SKIP_LEAD_SEC);
    expect(chapterTargetSec({ sec: 1530, kind: 'cmStart' })).toBe(1530);
    expect(chapterTargetSec({ sec: 0, kind: 'programStart' })).toBe(0);
    expect(chapterTargetSec({ sec: 0.2, kind: 'cmEnd' })).toBe(0);
  });
});

describe('chapterIndexAt（いまのチャプター）', () => {
  const points = chapterPoints(segments, TOTAL, off);
  it('区切りの2秒手前からを、その区切りのチャプターとみなす', () => {
    expect(chapterIndexAt(points, 0)).toBe(0);
    expect(chapterIndexAt(points, 27.9)).toBe(0);
    expect(chapterIndexAt(points, 30 - CHAPTER_ARRIVE_SEC)).toBe(1);
    expect(chapterIndexAt(points, 29.5)).toBe(1);
    expect(chapterIndexAt(points, 1000)).toBe(1);
    expect(chapterIndexAt(points, 3500)).toBe(7);
  });
  it('最初の区切りより前は-1', () => {
    expect(chapterIndexAt(chapterPoints(segments, TOTAL, on), 10)).toBe(-1);
  });
});

describe('nextChapterSec（次のチャプター）', () => {
  const points = chapterPoints(segments, TOTAL, off);

  it('番組の部分からは次のCMの頭へ、CMの中からはCMの終わりの0.5秒手前へ', () => {
    expect(nextChapterSec(points, 600)).toBe(1530);
    expect(nextChapterSec(points, 1560)).toBe(1649.5);
    expect(nextChapterSec(points, 10)).toBe(29.5);
  });

  it('CMの終わりの0.5秒手前に移ったあと（ずれて手前に着いても）、続けて押すと次の区切りへ', () => {
    expect(nextChapterSec(points, 1649.5)).toBe(2400);
    expect(nextChapterSec(points, 1648.2)).toBe(2400);
  });

  it('区切りの2秒より手前なら、その区切りへ', () => {
    expect(nextChapterSec(points, 1527.9)).toBe(1530);
    expect(nextChapterSec(points, 1528)).toBe(1649.5);
  });

  it('最後のチャプターではnull', () => {
    expect(nextChapterSec(points, 3389.5)).toBeNull();
    expect(nextChapterSec(points, 3500)).toBeNull();
    expect(nextChapterSec([], 10)).toBeNull();
    expect(nextChapterSec(points, Number.NaN)).toBeNull();
  });

  it('「CMを自動でとばす」がオンなら、CMの頭で止まらず番組の続きへ', () => {
    const autoPoints = chapterPoints(segments, TOTAL, on);
    expect(nextChapterSec(autoPoints, 600)).toBe(1649.5);
    expect(nextChapterSec(autoPoints, 1649.5)).toBe(2549.5);
    expect(nextChapterSec(autoPoints, 10)).toBe(29.5);
  });
});

describe('previousChapterSec（前のチャプター。レコーダーと同じ）', () => {
  const points = chapterPoints(segments, TOTAL, off);

  it('いまのチャプターの頭から3秒以上たっていれば、その頭に戻る', () => {
    expect(previousChapterSec(points, 1000)).toBe(29.5);
    expect(previousChapterSec(points, 30 + CHAPTER_RESTART_SEC)).toBe(29.5);
    expect(previousChapterSec(points, 1600)).toBe(1530);
  });

  it('頭の近く（3秒より前）なら、1つ前のチャプターの頭へ', () => {
    expect(previousChapterSec(points, 1532.9)).toBe(29.5);
    expect(previousChapterSec(points, 1651)).toBe(1530);
  });

  it('CMの終わりの0.5秒手前に移った直後（ずれて手前に着いても）は、1つ前へ', () => {
    expect(previousChapterSec(points, 1649.5)).toBe(1530);
    expect(previousChapterSec(points, 1648.2)).toBe(1530);
  });

  it('最初のチャプターでは番組の頭へ', () => {
    expect(previousChapterSec(points, 10)).toBe(0);
    expect(previousChapterSec(points, 1)).toBe(0);
    expect(previousChapterSec(points, 31)).toBe(0);
  });

  it('「CMを自動でとばす」がオンなら、CMの頭へは戻らない', () => {
    const autoPoints = chapterPoints(segments, TOTAL, on);
    expect(previousChapterSec(autoPoints, 1600)).toBe(29.5);
    expect(previousChapterSec(autoPoints, 1651)).toBe(29.5);
    expect(previousChapterSec(autoPoints, 1700)).toBe(1649.5);
  });

  it('最初の区切りより前（自動でとばすときの頭のCMの中）では録画の頭へ。前へ押して先へは進まない', () => {
    const autoPoints = chapterPoints(segments, TOTAL, on);
    expect(previousChapterSec(autoPoints, 10)).toBe(0);
    expect(previousChapterSec(autoPoints, 28.5)).toBe(0);
    expect(previousChapterSec(autoPoints, 29.7)).toBe(29.5);
  });

  it('区切りがなければnull', () => {
    expect(previousChapterSec([], 10)).toBeNull();
  });
});

describe('skippedSegmentFor（CMの終わりへ移ったときの、とばした区間）', () => {
  it('CMの終わりの0.5秒手前へ移ったときは、その区間。それ以外はnull', () => {
    expect(skippedSegmentFor(segments, 1649.5)).toBe(1);
    expect(skippedSegmentFor(segments, 29.5)).toBe(0);
    expect(skippedSegmentFor(segments, 1530)).toBeNull();
    expect(skippedSegmentFor(segments, 0)).toBeNull();
  });
});
