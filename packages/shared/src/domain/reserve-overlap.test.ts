import { describe, expect, it } from 'vitest';
import { DEFER_LEAD_MS, findReserveOverlap, reserveOverlapText } from './reserve-overlap';

const NOW = new Date('2026-11-12T12:00:00Z'); // 21:00 JST
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const win = (startMs: number, lenMs: number, recording = false) => ({
  startAt: at(startMs),
  endAt: at(startMs + lenMs),
  recording,
});

describe('findReserveOverlap', () => {
  it('今すぐ：15分以内に始まる予約と重なり、それより先は重ならない', () => {
    expect(findReserveOverlap([win(DEFER_LEAD_MS, 3_600_000)], NOW, NOW)).not.toBeNull();
    expect(findReserveOverlap([win(DEFER_LEAD_MS + 1, 3_600_000)], NOW, NOW)).toBeNull();
  });
  it('今すぐ：録画中は重なる。メンテナンス時刻では録画中の印を数えない', () => {
    const w = win(-7_200_000, 3_600_000, true);
    expect(findReserveOverlap([w], NOW, NOW)?.recording).toBe(true);
    expect(findReserveOverlap([w], new Date(NOW.getTime() + 3_600_000), NOW)).toBeNull();
  });
  it('メンテナンス時刻：その時刻に録画中の予約も直前の予約も「重なる」（先の時刻に「録画中」と書かない）', () => {
    const later = new Date(NOW.getTime() + 8 * 3_600_000);
    const during = win(7.5 * 3_600_000, 3_600_000);
    expect(findReserveOverlap([during], later, NOW)).toMatchObject({ recording: false });
    const soon = win(8 * 3_600_000 + 60_000, 3_600_000);
    expect(findReserveOverlap([soon], later, NOW)).toMatchObject({ recording: false });
  });
  it('最初の1件を返す', () => {
    const first = findReserveOverlap([win(600_000, 60_000), win(60_000, 60_000)], NOW, NOW);
    expect(first?.startAt.toISOString()).toBe(at(60_000));
  });
});

describe('reserveOverlapText', () => {
  it('重なる文と録画中の文', () => {
    const startAt = new Date('2026-11-12T12:00:00Z');
    expect(reserveOverlapText({ startAt, recording: false })).toBe(
      '11/12（木）21:00からの予約録画と重なるため、録画が終わってから反映します。',
    );
    expect(reserveOverlapText({ startAt, recording: true })).toBe(
      '11/12（木）21:00からの予約録画を録画中のため、録画が終わってから反映します。',
    );
  });
});
