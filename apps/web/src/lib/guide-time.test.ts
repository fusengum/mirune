import { describe, expect, it } from 'vitest';
import {
  MAX_FUTURE_DAYS,
  addDays,
  broadcastDayOf,
  dayDiff,
  dayEnd,
  dayStart,
  formatDayTab,
  guideRange,
  hourLabels,
  initialScrollMinute,
  listDays,
  minutesFromDayStart,
  parseGuideDay,
  resolveGuideDay,
} from './guide-time';

/** 日本時間の時刻（`2026-11-06T03:00`なら午前3時）をDateにする */
const jst = (text: string): Date => new Date(`${text}:00+09:00`);

describe('放送日（午前5時で切り替わる）', () => {
  it('午前5時より前は前の日、5時からは当日', () => {
    expect(broadcastDayOf(jst('2026-11-06T04:59'))).toBe('2026-11-05');
    expect(broadcastDayOf(jst('2026-11-06T05:00'))).toBe('2026-11-06');
    expect(broadcastDayOf(jst('2026-11-06T23:59'))).toBe('2026-11-06');
    expect(broadcastDayOf(jst('2026-11-07T00:30'))).toBe('2026-11-06');
  });

  it('月・年をまたぐ', () => {
    expect(broadcastDayOf(jst('2026-12-01T02:00'))).toBe('2026-11-30');
    expect(broadcastDayOf(jst('2027-01-01T04:00'))).toBe('2026-12-31');
  });

  it('日の始まり・終わりは午前5時（日本時間）で、24時間', () => {
    expect(dayStart('2026-11-06').toISOString()).toBe('2026-11-05T20:00:00.000Z');
    expect(dayEnd('2026-11-06').getTime() - dayStart('2026-11-06').getTime()).toBe(86_400_000);
    expect(dayEnd('2026-11-06').getTime()).toBe(dayStart('2026-11-07').getTime());
  });
});

describe('日の読み取りと計算', () => {
  it('実在するYYYY-MM-DDだけ読む', () => {
    expect(parseGuideDay('2026-11-06')).toBe('2026-11-06');
    for (const bad of [
      '2026-02-30',
      '2026-13-01',
      '2026-1-6',
      'today',
      '',
      undefined,
      ['2026-11-06'],
    ]) {
      expect(parseGuideDay(bad)).toBeNull();
    }
  });

  it('日を足す・引く、差を数える', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(dayDiff('2026-11-01', '2026-11-08')).toBe(7);
    expect(dayDiff('2026-11-08', '2026-11-01')).toBe(-7);
  });

  it('見出しは日付と曜日、今日には「今日」を付ける', () => {
    expect(formatDayTab('2026-11-05', '2026-11-06')).toBe('11/5（木）');
    expect(formatDayTab('2026-11-06', '2026-11-06')).toBe('11/6（金）今日');
  });

  it('時刻の軸は5時から始まり、23の次が0（24個）', () => {
    const hours = hourLabels();
    expect(hours).toHaveLength(24);
    expect(hours.slice(0, 3)).toEqual([5, 6, 7]);
    expect(hours.slice(18, 24)).toEqual([23, 0, 1, 2, 3, 4]);
  });

  it('日の始まりからの分', () => {
    expect(minutesFromDayStart('2026-11-06', jst('2026-11-06T05:00'))).toBe(0);
    expect(minutesFromDayStart('2026-11-06', jst('2026-11-07T01:30'))).toBe(20.5 * 60);
    expect(minutesFromDayStart('2026-11-06', jst('2026-11-06T04:00'))).toBe(-60);
  });
});

describe('表に出す日の範囲', () => {
  const now = jst('2026-11-07T18:30');
  const today = '2026-11-07';

  it('録画が残っているいちばん古い日から、番組情報があるいちばん先の日まで', () => {
    const range = guideRange({
      now,
      earliestRecordedStart: jst('2026-10-30T12:00'),
      latestProgramStart: jst('2026-11-10T20:00'),
    });
    expect(range).toEqual({ first: '2026-10-30', last: '2026-11-10' });
    expect(listDays(range)).toHaveLength(12);
  });

  it('深夜0〜5時の番組は前の日に数える', () => {
    const range = guideRange({
      now,
      earliestRecordedStart: jst('2026-10-31T02:00'),
      latestProgramStart: jst('2026-11-09T03:00'),
    });
    expect(range).toEqual({ first: '2026-10-30', last: '2026-11-08' });
  });

  it('録画も番組情報もなければ今日だけ', () => {
    const range = guideRange({ now, earliestRecordedStart: null, latestProgramStart: null });
    expect(range).toEqual({ first: today, last: today });
  });

  it('範囲は必ず今日を含む（録画が今日だけ・番組情報が過去までのとき）', () => {
    const range = guideRange({
      now,
      earliestRecordedStart: jst('2026-11-07T10:00'),
      latestProgramStart: jst('2026-11-06T22:00'),
    });
    expect(range).toEqual({ first: today, last: today });
  });

  it('過去はいちばん古い録画の日まで（上限なし）、先は7日まで', () => {
    const range = guideRange({
      now,
      earliestRecordedStart: jst('2026-06-01T12:00'),
      latestProgramStart: jst('2027-01-01T12:00'),
    });
    expect(range.first).toBe('2026-06-01');
    expect(range.last).toBe(addDays(today, MAX_FUTURE_DAYS));
  });

  it('指定の日は範囲に収め、指定がなければ今日', () => {
    const range = { first: '2026-11-01', last: '2026-11-09' };
    expect(resolveGuideDay(null, range, today)).toBe(today);
    expect(resolveGuideDay('2026-10-01', range, today)).toBe('2026-11-01');
    expect(resolveGuideDay('2026-12-01', range, today)).toBe('2026-11-09');
    expect(resolveGuideDay('2026-11-04', range, today)).toBe('2026-11-04');
  });
});

describe('開いたときの位置', () => {
  it('今日の表は「いま」の1時間前（日の始まりからの分）', () => {
    expect(initialScrollMinute(jst('2026-11-07T18:30'), '2026-11-07')).toBe(12.5 * 60);
  });

  it('日の始まりに近いときは0より前にならない', () => {
    expect(initialScrollMinute(jst('2026-11-07T05:20'), '2026-11-07')).toBe(0);
  });

  it('今日でない日は夕方（18時）から', () => {
    expect(initialScrollMinute(jst('2026-11-07T18:30'), '2026-11-05')).toBe(13 * 60);
    expect(initialScrollMinute(jst('2026-11-07T18:30'), '2026-11-09')).toBe(13 * 60);
  });
});
