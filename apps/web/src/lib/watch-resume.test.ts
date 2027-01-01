import { describe, expect, it } from 'vitest';
import {
  MIN_RESUME_SEC,
  decideWatchSave,
  finishWindowSec,
  progressOf,
  recordOffsetMs,
  resumeSecOf,
} from './watch-resume';

const basis = (over: Partial<Parameters<typeof decideWatchSave>[1]> = {}) => ({
  offsetMs: 0,
  totalSec: 1800,
  recording: false,
  ...over,
});

describe('finishWindowSec', () => {
  it('全長の3 %で、30秒〜5分に収める', () => {
    expect(finishWindowSec(600)).toBe(30);
    expect(finishWindowSec(1800)).toBeCloseTo(54);
    expect(finishWindowSec(3600 * 3)).toBe(300);
  });
});

describe('recordOffsetMs', () => {
  const start = new Date('2026-11-08T12:00:00Z');
  it('録画の頭が番組の先頭より後なら正、前なら負、不明なら0', () => {
    expect(recordOffsetMs(new Date('2026-11-08T12:20:00Z'), start)).toBe(1_200_000);
    expect(recordOffsetMs(new Date('2026-11-08T11:59:58Z'), start)).toBe(-2000);
    expect(recordOffsetMs(null, start)).toBe(0);
  });
});

describe('decideWatchSave', () => {
  it('途中の位置は、放送の時間軸（録画の頭のずれを足した値）で保存する', () => {
    expect(decideWatchSave(600, basis())).toEqual({ finished: false, positionMs: 600_000 });
    expect(decideWatchSave(600, basis({ offsetMs: 1_200_000 }))).toEqual({
      finished: false,
      positionMs: 1_800_000,
    });
  });

  it('終わり近くまで見たら見終わった', () => {
    expect(decideWatchSave(1800 - 54, basis())).toEqual({ finished: true });
    expect(decideWatchSave(1800, basis())).toEqual({ finished: true });
    expect(decideWatchSave(99_999, basis())).toEqual({ finished: true });
  });

  it('終わりの手前なら見終わっていない', () => {
    expect(decideWatchSave(1800 - 55, basis())).toEqual({
      finished: false,
      positionMs: 1_745_000,
    });
  });

  it('録画中の番組は、終わり近くでも見終わった扱いにしない', () => {
    expect(decideWatchSave(1790, basis({ recording: true }))).toEqual({
      finished: false,
      positionMs: 1_790_000,
    });
  });

  it('負の値や数でない値は0に直し、録画の頭が番組の先頭より前でも負にしない', () => {
    expect(decideWatchSave(-5, basis())).toEqual({ finished: false, positionMs: 0 });
    expect(decideWatchSave(Number.NaN, basis())).toEqual({ finished: false, positionMs: 0 });
    expect(decideWatchSave(1, basis({ offsetMs: -2000 }))).toEqual({
      finished: false,
      positionMs: 0,
    });
  });
});

describe('resumeSecOf', () => {
  it('保存した位置から、この録画の頭からの秒を出す', () => {
    expect(resumeSecOf({ positionMs: 600_000, finished: false }, basis())).toBe(600);
    expect(
      resumeSecOf({ positionMs: 1_800_000, finished: false }, basis({ offsetMs: 1_200_000 })),
    ).toBe(600);
  });

  it('なし・見終わった・始めに近い位置はnull', () => {
    expect(resumeSecOf(null, basis())).toBeNull();
    expect(resumeSecOf({ positionMs: 600_000, finished: true }, basis())).toBeNull();
    expect(
      resumeSecOf({ positionMs: (MIN_RESUME_SEC - 1) * 1000, finished: false }, basis()),
    ).toBeNull();
    expect(resumeSecOf({ positionMs: MIN_RESUME_SEC * 1000, finished: false }, basis())).toBe(10);
  });

  it('分かれた別の録画で見ていた位置は、この録画の範囲の外なのでnull', () => {
    // 録画A（番組の先頭から0〜11分）と録画B（13分から）。Bの5分は、番組の先頭から18分
    const stored = { positionMs: 18 * 60_000, finished: false };
    expect(resumeSecOf(stored, basis({ offsetMs: 13 * 60_000, totalSec: 47 * 60 }))).toBe(300);
    expect(resumeSecOf(stored, basis({ offsetMs: 0, totalSec: 11 * 60 }))).toBeNull();
  });

  it('録画の終わり近くはnull、録画中は終わりを見ない', () => {
    expect(resumeSecOf({ positionMs: 1_790_000, finished: false }, basis())).toBeNull();
    expect(
      resumeSecOf({ positionMs: 1_790_000, finished: false }, basis({ recording: true })),
    ).toBe(1790);
  });
});

describe('progressOf', () => {
  it('番組の長さに対する割合を出す', () => {
    expect(progressOf({ positionMs: 900_000, finished: false }, 1_800_000)).toEqual({
      ratio: 0.5,
      finished: false,
    });
  });
  it('見終わった番組は1、始めに近い・記録なし・長さ不明はnull', () => {
    expect(progressOf({ positionMs: 0, finished: true }, 1_800_000)).toEqual({
      ratio: 1,
      finished: true,
    });
    expect(progressOf({ positionMs: 5000, finished: false }, 1_800_000)).toBeNull();
    expect(progressOf(null, 1_800_000)).toBeNull();
    expect(progressOf({ positionMs: 900_000, finished: false }, 0)).toBeNull();
  });
  it('割合は1 %〜99 %に収める', () => {
    expect(progressOf({ positionMs: 99_000_000, finished: false }, 1_800_000)?.ratio).toBe(0.99);
  });
});
