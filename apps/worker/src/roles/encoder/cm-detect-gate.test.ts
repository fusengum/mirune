import { describe, expect, it } from 'vitest';
import {
  CM_DETECT_SOON_MS,
  cmDetectAccepting,
  cmDetectBlock,
  cmDetectCommonBlock,
  cmDetectSlots,
} from './cm-detect-gate';

// 日本時間の14時（UTCの5時）
const NOW = new Date('2026-11-10T14:00:00+09:00');
const open = {
  now: NOW,
  draining: false,
  transcodes: 0,
  urgentWaiting: 0,
  convertWaiting: 0,
  cmLogoBusy: false,
  windowStart: null,
  windowEnd: null,
};

describe('番組ごとの検出を始めてよいか', () => {
  it('止める理由がなければ始める（時間帯の設定がなければ常時）', () => {
    expect(cmDetectBlock(open, null)).toBeNull();
    expect(cmDetectCommonBlock(open)).toBeNull();
  });

  it('視聴の変換中、急ぎの変換の待ち、ロゴ作り、更新の合図の間は始めない', () => {
    expect(cmDetectBlock({ ...open, transcodes: 1 }, null)).toBe('viewing');
    expect(cmDetectBlock({ ...open, urgentWaiting: 2 }, null)).toBe('urgent');
    expect(cmDetectBlock({ ...open, cmLogoBusy: true }, null)).toBe('cm_logo');
    expect(cmDetectBlock({ ...open, draining: true, transcodes: 1 }, null)).toBe('draining');
    // 上書きが近くても、変換と視聴を優先する
    expect(cmDetectBlock({ ...open, transcodes: 1 }, NOW.getTime() + 60_000)).toBe('viewing');
  });

  it('変換を行う時間帯の外は始めない。ただしDRの上書きまで6時間を切った番組は動かす', () => {
    const night = { ...open, windowStart: 1, windowEnd: 6 };
    expect(cmDetectBlock(night, null)).toBe('window');
    expect(cmDetectBlock(night, NOW.getTime() + CM_DETECT_SOON_MS + 60_000)).toBe('window');
    expect(cmDetectBlock(night, NOW.getTime() + CM_DETECT_SOON_MS - 60_000)).toBeNull();
    // 時間帯の中
    expect(cmDetectBlock({ ...open, windowStart: 13, windowEnd: 15 }, null)).toBeNull();
    // 時間帯はWorkerを止める理由にしない（番組ごとに決める）
    expect(cmDetectCommonBlock(night)).toBeNull();
  });
});

describe('同時に調べてよい数（§4.22の9）', () => {
  it('変換の順番待ちがなく、視聴のための変換が動いていなければ上限まで', () => {
    expect(cmDetectSlots(open, 2)).toBe(2);
    expect(cmDetectSlots(open, 4)).toBe(4);
    expect(cmDetectSlots(open, 1)).toBe(1);
  });

  it('変換の順番待ちがあれば1本。急ぎでない変換の待ちは、検出そのものは止めない', () => {
    expect(cmDetectSlots({ ...open, convertWaiting: 3 }, 2)).toBe(1);
    expect(cmDetectBlock({ ...open, convertWaiting: 3 }, null)).toBeNull();
  });

  it('止める理由（視聴、急ぎの変換、ロゴ作り、更新の合図）があれば0', () => {
    expect(cmDetectSlots({ ...open, transcodes: 1 }, 2)).toBe(0);
    expect(cmDetectSlots({ ...open, urgentWaiting: 1 }, 2)).toBe(0);
    expect(cmDetectSlots({ ...open, cmLogoBusy: true }, 2)).toBe(0);
    expect(cmDetectSlots({ ...open, draining: true }, 2)).toBe(0);
  });

  it('時間帯は数に入れない（番組ごとに決める）', () => {
    expect(cmDetectSlots({ ...open, windowStart: 1, windowEnd: 6 }, 2)).toBe(2);
  });
});

describe('受け付けている数（別のマシンが任せるか決めるのに使う。§4.22の7）', () => {
  it('止める理由がなければ同時に調べてよい数、あれば0', () => {
    expect(cmDetectAccepting(open, 2)).toBe(2);
    expect(cmDetectAccepting({ ...open, convertWaiting: 1 }, 2)).toBe(1);
    expect(cmDetectAccepting({ ...open, transcodes: 1 }, 2)).toBe(0);
    expect(cmDetectAccepting({ ...open, draining: true }, 2)).toBe(0);
  });

  it('時間帯の外は0、中なら数（cmDetectSlotsは時間帯を見ないので、時間帯の外でも数を返す）', () => {
    const outside = { ...open, windowStart: 1, windowEnd: 6 };
    expect(cmDetectSlots(outside, 2)).toBe(2);
    expect(cmDetectAccepting(outside, 2)).toBe(0);
    expect(cmDetectAccepting({ ...open, windowStart: 10, windowEnd: 18 }, 2)).toBe(2);
  });
});
