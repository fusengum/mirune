import { describe, expect, it } from 'vitest';
import { broadcastHint, earliestBroadcastHint } from './watch-source';
import type { PartVariant, WatchTimeline } from './watch-timeline';

const now = new Date('2026-11-05T12:00:00+09:00');
const none = { stored: null, availableUntil: null, expiresAt: null, overwriteAt: null } as const;

describe('broadcastHint', () => {
  it('全録中のリングは、上書きされる見込みの日時', () => {
    expect(
      broadcastHint({ ...none, overwriteAt: new Date('2026-11-07T21:00:00+09:00') }, now),
    ).toBe('11/7（土）21:00ごろまで');
  });

  it('上書きの見込みが過ぎていれば「まもなく上書き」', () => {
    expect(
      broadcastHint({ ...none, overwriteAt: new Date('2026-11-05T11:00:00+09:00') }, now),
    ).toBe('まもなく上書き');
  });

  it('見込みが分からなければnull', () => {
    expect(broadcastHint(none, now)).toBeNull();
  });

  it('全録から外した局は、再生できる期限', () => {
    expect(
      broadcastHint(
        { ...none, stored: 'detached', availableUntil: new Date('2026-11-20T04:00:00+09:00') },
        now,
      ),
    ).toBe('11/20（金）04:00ごろまで');
  });

  it('残した番組のコピーは、自動削除までの目安。期限がなければnull', () => {
    expect(
      broadcastHint(
        { ...none, stored: 'copy', expiresAt: new Date('2026-11-10T12:00:00+09:00') },
        now,
      ),
    ).toBe('あと5日で削除');
    expect(broadcastHint({ ...none, stored: 'copy' }, now)).toBeNull();
  });
});

describe('earliestBroadcastHint（録画が分かれた番組）', () => {
  const now = new Date('2026-11-05T12:00:00+09:00');
  const dr = (expiresAt: Date | null, stored: PartVariant['stored']): PartVariant => ({
    mediaId: 1,
    recording: false,
    expiresAt,
    stored,
  });
  const timeline = (drs: (PartVariant | null)[]): WatchTimeline => ({
    parts: drs.map((broadcast, i) => ({
      key: String(i),
      startSec: i * 100,
      durationSec: 100,
      trimHeadSec: 0,
      broadcast,
      converted: null,
      cm: null,
    })),
    gaps: [],
    totalSec: drs.length * 100,
    offsetMs: 0,
    recording: false,
  });

  it('録画ごとの期限のうち最も早いものの文', () => {
    const later = new Date('2026-11-20T12:00:00+09:00');
    const sooner = new Date('2026-11-10T12:00:00+09:00');
    expect(earliestBroadcastHint(timeline([dr(later, 'copy'), dr(sooner, 'copy')]), now)).toBe(
      'あと5日で削除',
    );
  });

  it('DRのない録画と期限のない録画は数えない。なければnull', () => {
    expect(earliestBroadcastHint(timeline([null, dr(null, null)]), now)).toBeNull();
  });
});
