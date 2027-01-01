import { describe, expect, it } from 'vitest';
import { type ReservationListItem, isMissedReservation, mergeContinuations } from './reservations';

describe('isMissedReservation（予約の画面の「録れなかった予約」）', () => {
  it('失敗と、一部だけ録れたものを含める', () => {
    expect(isMissedReservation({ status: 'failed', isPartial: false })).toBe(true);
    expect(isMissedReservation({ status: 'finished', isPartial: true })).toBe(true);
  });

  it('うまく録れたもの、取り消し、結果の確認不能は含めない', () => {
    expect(isMissedReservation({ status: 'finished', isPartial: false })).toBe(false);
    expect(isMissedReservation({ status: 'cancelled', isPartial: true })).toBe(false);
    expect(isMissedReservation({ status: 'expired', isPartial: false })).toBe(false);
  });
});

describe('mergeContinuations（続きのある予約を1番組1行に）', () => {
  const item = (id: number, over: Partial<ReservationListItem>): ReservationListItem => ({
    id,
    programId: 7,
    programName: '番組',
    channelName: '局',
    startAt: new Date(`2026-11-18T12:0${id}:00Z`),
    endAt: new Date('2026-11-18T13:00:00Z'),
    programDurationMs: 3_600_000,
    mode: 'tuner',
    status: 'failed',
    conflict: false,
    failedReason: 'interrupted',
    fromRule: false,
    recordedMs: null,
    isPartial: true,
    watchMediaId: 99,
    kept: false,
    continuesId: null,
    gapMs: null,
    ...over,
  });

  it('鎖の最後の行だけを残し、録れた長さの合計と録画がない区間を持たせる', () => {
    const merged = mergeContinuations([
      item(1, { recordedMs: 1_200_000 }),
      item(2, { continuesId: 1, recordedMs: 1_200_000 }),
      item(3, { continuesId: 2, status: 'finished', failedReason: null, recordedMs: 1_080_000 }),
      item(9, { programId: 8, status: 'finished', isPartial: false, recordedMs: 3_600_000 }),
    ]);
    expect(merged.map((m) => m.id)).toEqual([3, 9]);
    expect(merged[0]).toMatchObject({
      recordedMs: 3_480_000,
      gapMs: 120_000,
      startAt: new Date('2026-11-18T12:01:00Z'),
    });
    expect(merged[1]?.gapMs).toBeNull();
    expect(isMissedReservation(merged[0] ?? item(0, {}))).toBe(true);
  });

  it('録画を削除したあと（録れた長さが分からない）は、録画がない区間を出さない', () => {
    const merged = mergeContinuations([
      item(1, { recordedMs: null }),
      item(2, { continuesId: 1, status: 'finished', failedReason: null, recordedMs: null }),
    ]);
    expect(merged.map((m) => m.id)).toEqual([2]);
    expect(merged[0]?.gapMs).toBeNull();
  });
});
