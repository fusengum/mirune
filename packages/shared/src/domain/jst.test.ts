import { describe, expect, it } from 'vitest';
import {
  inJst,
  jstAt,
  jstDateKey,
  jstDateTimeText,
  jstHourOf,
  jstYearMonthPath,
  nextJstTime,
  startOfJstDay,
  startOfJstHour,
} from './jst';

// 日本時間は+9時間で夏時間がない。足し算で求めた値を正解にして、ライブラリ経由の値と照らす
const OFFSET = 9 * 3_600_000;
const DAY = 86_400_000;

const samples: number[] = [];
let x = 20261206;
const random = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
for (let i = 0; i < 1500; i++)
  samples.push(Math.floor(Date.UTC(2020, 0, 1) + random() * 11 * 365 * DAY));
// 日本時間の0時・年末・うるう日の前後
for (const edge of [
  Date.UTC(2026, 11, 31, 15),
  Date.UTC(2028, 1, 28, 15),
  Date.UTC(2028, 1, 29, 15),
])
  for (const d of [-1, 0, 1]) samples.push(edge + d);

describe('日本時間の読み書き', () => {
  // 1500件のサンプルを確かめるので、CIでほかのジョブとCPUを取り合うと5秒を超えることがある
  it('日付・時・日の始まりは、+9時間の暦と一致する', { timeout: 30_000 }, () => {
    for (const t of samples) {
      const shifted = new Date(t + OFFSET);
      expect(jstDateKey(t)).toBe(shifted.toISOString().slice(0, 10));
      expect(jstDateTimeText(new Date(t))).toBe(
        shifted.toISOString().slice(0, 16).replace('T', ' '),
      );
      expect(jstHourOf(t)).toBe(shifted.getUTCHours());
      expect(jstYearMonthPath(t)).toBe(shifted.toISOString().slice(0, 7).replace('-', '/'));
      expect(startOfJstDay(t).getTime()).toBe(Math.floor((t + OFFSET) / DAY) * DAY - OFFSET);
      expect(startOfJstHour(t).getTime()).toBe(Math.floor(t / 3_600_000) * 3_600_000);
    }
  });

  it('日本時間の年月日時分秒から作る。存在しない日付は繰り上がる', () => {
    expect(jstAt(2026, 11, 6, 5).toISOString()).toBe('2026-11-05T20:00:00.000Z');
    expect(jstAt(2026, 12, 6).toISOString()).toBe('2026-12-05T15:00:00.000Z');
    const overflow = inJst(jstAt(2026, 2, 30));
    expect([overflow.getMonth(), overflow.getDate()]).toEqual([2, 2]);
  });

  it('決まった時刻の次の到来。いまがちょうどその時刻なら翌日', () => {
    const now = jstAt(2026, 12, 6, 3, 30);
    expect(nextJstTime('03:30', now).getTime()).toBe(jstAt(2026, 12, 7, 3, 30).getTime());
    expect(nextJstTime('03:31', now).getTime()).toBe(jstAt(2026, 12, 6, 3, 31).getTime());
    expect(nextJstTime('00:00', now).getTime()).toBe(jstAt(2026, 12, 7).getTime());
  });
});
