import { describe, expect, it } from 'vitest';
import {
  LOGO_REFRESH_AFTER_MS,
  LOGO_RETRY_AFTER_MS,
  LOGO_RETRY_AFTER_UNAVAILABLE_MS,
  LOGO_TIMEOUT_MS,
  LogoTracker,
  isLogoGroupDue,
  overlapsBroadcastCollection,
} from './logo-schedule';

const jst = (text: string): Date => new Date(`${text}:00+09:00`);
const HOUR = 3_600_000;

describe('Bの収集と重ならない時刻（受信を使う電波）', () => {
  const clear = (text: string) => !overlapsBroadcastCollection(jst(text), LOGO_TIMEOUT_MS);

  it('毎時41分の収集を避ける：12分の収集が40分までに終わる開始（28分まで）だけ通す', () => {
    expect(clear('2026-11-07T14:00')).toBe(true);
    expect(clear('2026-11-07T14:28')).toBe(true);
    expect(clear('2026-11-07T14:29')).toBe(false);
    expect(clear('2026-11-07T14:41')).toBe(false);
    expect(clear('2026-11-07T14:59')).toBe(false);
  });

  it('08時台と20時台は、00分から20分まで（08:01、08:11の仕事）も避ける', () => {
    expect(clear('2026-11-07T08:00')).toBe(false);
    expect(clear('2026-11-07T08:19')).toBe(false);
    expect(clear('2026-11-07T08:20')).toBe(true);
    expect(clear('2026-11-07T20:05')).toBe(false);
    expect(clear('2026-11-07T20:20')).toBe(true);
    expect(clear('2026-11-07T07:28')).toBe(true);
    // 08時と20時以外は00分から始めてよい
    expect(clear('2026-11-07T09:00')).toBe(true);
  });

  it('日本時間で判定する（UTCの23:00は日本の08:00）', () => {
    expect(overlapsBroadcastCollection(new Date('2026-11-06T23:05:00Z'), LOGO_TIMEOUT_MS)).toBe(
      true,
    );
    expect(overlapsBroadcastCollection(new Date('2026-11-06T23:25:00Z'), LOGO_TIMEOUT_MS)).toBe(
      false,
    );
  });

  it('収集が短ければ、その分だけ後ろまで開始できる', () => {
    expect(overlapsBroadcastCollection(jst('2026-11-07T14:35'), 3 * 60_000)).toBe(false);
    expect(overlapsBroadcastCollection(jst('2026-11-07T14:38'), 3 * 60_000)).toBe(true);
  });
});

describe('集めに行く時期', () => {
  const now = 1_800_000_000_000;
  const due = (over: Partial<Parameters<typeof isLogoGroupDue>[0]>) =>
    isLogoGroupDue({ missing: false, lastAt: null, lastOutcome: null, now, ...over });

  it('一度も集めていなければ、すぐ', () => {
    expect(due({ missing: true })).toBe(true);
    expect(due({ missing: false })).toBe(true);
  });

  it('足りないうちは、集めきれなかった（時間切れ）なら12時間あけて順に回す', () => {
    const last = { missing: true, lastOutcome: 'timeout' } as const;
    expect(due({ ...last, lastAt: now - LOGO_RETRY_AFTER_MS + 1 })).toBe(false);
    expect(due({ ...last, lastAt: now - LOGO_RETRY_AFTER_MS })).toBe(true);
  });

  it('受信できなかった（チューナーを取れない・途中で切れた）なら1時間でやり直す', () => {
    const last = { missing: true, lastOutcome: 'unavailable' } as const;
    expect(due({ ...last, lastAt: now - LOGO_RETRY_AFTER_UNAVAILABLE_MS + 1 })).toBe(false);
    expect(due({ ...last, lastAt: now - LOGO_RETRY_AFTER_UNAVAILABLE_MS })).toBe(true);
    expect(LOGO_RETRY_AFTER_UNAVAILABLE_MS).toBe(HOUR);
  });

  it('そろったら、月1回ほどの見直し（30日）', () => {
    const last = { missing: false, lastOutcome: 'complete' } as const;
    expect(due({ ...last, lastAt: now - 29 * 24 * HOUR })).toBe(false);
    expect(due({ ...last, lastAt: now - LOGO_REFRESH_AFTER_MS })).toBe(true);
  });
});

describe('LogoTracker', () => {
  const w = [
    { networkId: 32741, logoId: 1 },
    { networkId: 32741, logoId: 2 },
  ];

  it('求めているロゴのすべてに表示向けの種類（5か3）が届いたら完了', () => {
    const tracker = new LogoTracker(w);
    tracker.add({ networkId: 32741, logoId: 1, type: 0, version: 3 });
    // 表示に向かない種類（0）では、完了にならない
    expect(tracker.complete).toBe(false);
    tracker.add({ networkId: 32741, logoId: 1, type: 3, version: 3 });
    expect(tracker.complete).toBe(false);
    expect(tracker.missingCount).toBe(1);
    tracker.add({ networkId: 32741, logoId: 2, type: 5, version: 3 });
    expect(tracker.complete).toBe(true);
  });

  it('求めていないロゴ（別の局のロゴ）は完了に数えない', () => {
    const tracker = new LogoTracker(w);
    tracker.add({ networkId: 32741, logoId: 99, type: 5, version: 1 });
    tracker.add({ networkId: 32741, logoId: 1, type: 5, version: 1 });
    expect(tracker.missingCount).toBe(1);
    expect(tracker.complete).toBe(false);
  });

  it('同じロゴ（種類と版が同じ）は周回のたびに届くので、最初の1回だけ新しいとする', () => {
    const tracker = new LogoTracker(w);
    const logo = { networkId: 32741, logoId: 1, type: 5, version: 3 };
    expect(tracker.add(logo)).toBe(true);
    expect(tracker.add(logo)).toBe(false);
    // 版が上がったら新しい
    expect(tracker.add({ ...logo, version: 4 })).toBe(true);
  });

  it('logo_id 0（NHK）も求められる。求めるロゴがない電波は完了にならない', () => {
    const nhk = new LogoTracker([{ networkId: 32736, logoId: 0 }]);
    nhk.add({ networkId: 32736, logoId: 0, type: 3, version: 1 });
    expect(nhk.complete).toBe(true);
    expect(new LogoTracker([]).complete).toBe(false);
  });
});
