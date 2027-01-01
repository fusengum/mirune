import { describe, expect, it } from 'vitest';
import {
  BREAK_GRACE_MS,
  MIN_BREAK_MS,
  broadcastBreakAt,
  findBroadcastBreaks,
  type ProgramSpan,
} from './broadcast-break';

const t = (hhmm: string): Date => new Date(`2026-11-09T${hhmm}:00+09:00`);
const span = (start: string, end: string): ProgramSpan => ({ startAt: t(start), endAt: t(end) });

// BS11の例：04:00〜04:01「エンディング」のあと04:59の「オープニング」まで番組がない
const bs11 = [span('03:30', '04:00'), span('04:00', '04:01'), span('04:59', '05:00')];

describe('broadcastBreakAt', () => {
  it('番組の隙間の中は休止', () => {
    expect(broadcastBreakAt(bs11, t('04:30'))).toEqual({ from: t('04:01'), to: t('04:59') });
  });

  it('隙間の始まりは休止、終わりの時刻は次の番組なので休止ではない', () => {
    expect(broadcastBreakAt(bs11, t('04:01'))).not.toBeNull();
    expect(broadcastBreakAt(bs11, t('04:59'))).toBeNull();
  });

  it('放送中の番組があれば休止ではない（ほかの番組と重なっていても）', () => {
    expect(broadcastBreakAt([...bs11, span('04:10', '04:40')], t('04:30'))).toBeNull();
  });

  it('番組情報が空の局は休止と見なさない', () => {
    expect(broadcastBreakAt([], t('04:30'))).toBeNull();
  });

  it('前の番組か次の番組が分からないときは休止と見なさない', () => {
    expect(broadcastBreakAt([span('04:59', '05:00')], t('04:30'))).toBeNull();
    expect(broadcastBreakAt([span('03:30', '04:00')], t('04:30'))).toBeNull();
  });

  it(`隙間が${MIN_BREAK_MS / 1000}秒に満たなければ休止ではない`, () => {
    const spans = [
      { startAt: t('03:00'), endAt: new Date(t('04:00').getTime()) },
      { startAt: new Date(t('04:00').getTime() + MIN_BREAK_MS - 1), endAt: t('05:00') },
    ];
    expect(broadcastBreakAt(spans, new Date(t('04:00').getTime() + 10_000))).toBeNull();
  });

  it('壊れた行（終わりが始まり以前）は無いものとする', () => {
    expect(broadcastBreakAt([...bs11, span('04:30', '04:30')], t('04:20'))).toEqual({
      from: t('04:01'),
      to: t('04:59'),
    });
  });

  it('休止が明けた直後は、猶予のあいだだけ休止のつづきとして扱う', () => {
    const spans = [span('03:30', '04:00'), span('05:00', '06:00')];
    const after = new Date(t('05:00').getTime() + 30_000);
    expect(broadcastBreakAt(spans, after)).toBeNull();
    expect(broadcastBreakAt(spans, after, BREAK_GRACE_MS)).toEqual({
      from: t('04:00'),
      to: t('05:00'),
    });
    // 猶予を過ぎれば休止ではない
    expect(
      broadcastBreakAt(spans, new Date(t('05:00').getTime() + BREAK_GRACE_MS + 1), BREAK_GRACE_MS),
    ).toBeNull();
  });
});

describe('findBroadcastBreaks', () => {
  it('期間と重なる休止を時刻順に返す', () => {
    const spans = [
      span('01:00', '02:00'),
      span('02:00', '03:00'),
      span('04:30', '05:00'),
      span('05:00', '06:00'),
      span('07:00', '08:00'),
    ];
    expect(findBroadcastBreaks(spans, t('00:00'), t('23:00'))).toEqual([
      { from: t('03:00'), to: t('04:30') },
      { from: t('06:00'), to: t('07:00') },
    ]);
    expect(findBroadcastBreaks(spans, t('03:10'), t('03:20'))).toEqual([
      { from: t('03:00'), to: t('04:30') },
    ]);
    expect(findBroadcastBreaks(spans, t('04:40'), t('05:30'))).toEqual([]);
  });

  it('長い番組が先にあって、ほかの番組が重なっていても、隙間だけを返す', () => {
    const spans = [span('01:00', '05:00'), span('02:00', '03:00'), span('06:00', '07:00')];
    expect(findBroadcastBreaks(spans, t('00:00'), t('23:00'))).toEqual([
      { from: t('05:00'), to: t('06:00') },
    ]);
  });
});
