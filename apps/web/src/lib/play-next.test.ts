import { describe, expect, it } from 'vitest';
import { parsePlayNext } from './play-next';

const ok = { programId: 7, unattended: 1, speed: 1.25, muted: false, volume: 0.5 };

describe('parsePlayNext', () => {
  it('正しい値を読む', () => {
    expect(parsePlayNext(JSON.stringify(ok))).toEqual(ok);
  });
  it('なし・壊れた文字列・オブジェクトでない値はnull', () => {
    expect(parsePlayNext(null)).toBeNull();
    expect(parsePlayNext('{')).toBeNull();
    expect(parsePlayNext('3')).toBeNull();
    expect(parsePlayNext('null')).toBeNull();
  });
  it('範囲や型が違う値はnull', () => {
    for (const bad of [
      { ...ok, programId: 0 },
      { ...ok, programId: 1.5 },
      { ...ok, unattended: -1 },
      { ...ok, speed: 3 },
      { ...ok, muted: 'no' },
      { ...ok, volume: 1.5 },
      { ...ok, volume: Number.NaN },
      { programId: 7 },
    ]) {
      expect(parsePlayNext(JSON.stringify(bad))).toBeNull();
    }
  });
});

describe('番組の詳細などの再生のボタンからの印', () => {
  it('速さ・消音・音量を持たない印も読める（プレーヤーの今の値のまま始める）', () => {
    expect(parsePlayNext(JSON.stringify({ programId: 7, unattended: 0 }))).toEqual({
      programId: 7,
      unattended: 0,
    });
  });

  it('一部だけ持つ印は壊れているとみなす', () => {
    expect(parsePlayNext(JSON.stringify({ programId: 7, unattended: 0, speed: 1 }))).toBeNull();
  });
});
