import { describe, expect, it } from 'vitest';
import {
  bufferedAheadSec,
  interpretStep,
  rangeHeader,
  shouldFetchNow,
  totalSizeOf,
} from './player-fetch';

const ranges = (list: [number, number][]) => ({
  length: list.length,
  start: (i: number) => list[i]![0],
  end: (i: number) => list[i]![1],
});

describe('bufferedAheadSec', () => {
  it('いまの位置を含む範囲の先までの秒数。止まっていれば十分とみなす', () => {
    const video = { currentTime: 10, paused: false, ended: false, buffered: ranges([[0, 18]]) };
    expect(bufferedAheadSec(video)).toBe(8);
    expect(bufferedAheadSec({ ...video, paused: true })).toBe(Number.POSITIVE_INFINITY);
    expect(bufferedAheadSec({ ...video, buffered: ranges([[20, 30]]) })).toBe(0);
    // 範囲の始まりより0.5秒手前までは含める（シーク直後）
    expect(bufferedAheadSec({ ...video, currentTime: 19.7, buffered: ranges([[20, 30]]) })).toBe(
      30 - 19.7,
    );
  });
});

describe('shouldFetchNow', () => {
  it('先読みが6秒以上なら読む。足りなくても前回から2秒過ぎていれば読む', () => {
    expect(shouldFetchNow(6, 0)).toBe(true);
    expect(shouldFetchNow(2, 1000)).toBe(false);
    expect(shouldFetchNow(0, 2000)).toBe(true);
    expect(shouldFetchNow(Number.POSITIVE_INFINITY, 0)).toBe(true);
  });
});

describe('rangeHeader / totalSizeOf / interpretStep', () => {
  it('読み終えた1バイト手前から、決まった量だけ頼む', () => {
    expect(rangeHeader(0, 1000)).toBe('bytes=0-999');
    expect(rangeHeader(5000, 1000)).toBe('bytes=4999-5998');
  });
  it('Content-Rangeから全体の大きさ', () => {
    expect(totalSizeOf('bytes 0-999/5000')).toBe(5000);
    expect(totalSizeOf(null)).toBeNull();
    expect(totalSizeOf('bytes */5000')).toBe(5000);
  });
  it('206は重なりの1バイトを除き、残りがあるかを返す。200は全体、ほかはnull', () => {
    const body = new Uint8Array([9, 1, 2, 3]);
    expect(interpretStep(206, body, 'bytes 4999-5002/9000', 5000)).toEqual({
      bytes: body.subarray(1),
      offset: 5003,
      more: true,
    });
    expect(interpretStep(206, body, 'bytes 0-3/4', 0)).toEqual({
      bytes: body,
      offset: 4,
      more: false,
    });
    expect(interpretStep(200, body, null, 0)).toEqual({ bytes: body, offset: 4, more: false });
    expect(interpretStep(416, body, 'bytes */4', 4)).toBeNull();
    expect(interpretStep(404, body, null, 0)).toBeNull();
  });
});
