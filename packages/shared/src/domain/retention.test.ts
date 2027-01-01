import { describe, expect, it } from 'vitest';
import {
  type RetentionInput,
  type RetentionMedia,
  freePercent,
  isOverwriteRisk,
  planRetention,
} from './index';

const GB = 1_000_000_000;
const DAY = 86_400_000;
const now = new Date('2026-11-07T04:00:00+09:00');
const daysAgo = (days: number) => new Date(now.getTime() - days * DAY);

let nextId = 1;
function media(overrides: Partial<RetentionMedia> = {}): RetentionMedia {
  const mediaId = nextId++;
  return {
    mediaId,
    programId: 1000 + mediaId,
    quality: 'standard',
    sizeBytes: 2 * GB,
    recordedFrom: daysAgo(1),
    expiresAt: new Date(now.getTime() + 13 * DAY),
    kept: false,
    ...overrides,
  };
}

const plan = (list: RetentionMedia[], overrides: Partial<RetentionInput> = {}) =>
  planRetention({
    media: list,
    now,
    expire: true,
    capacity: { freeBytes: 500 * GB, totalBytes: 1000 * GB },
    thresholdPercent: 5,
    maxDeletes: 500,
    ...overrides,
  });

const ids = (p: ReturnType<typeof plan>) => p.actions.map((a) => a.mediaId);

describe('planRetention：保持期間', () => {
  it('期限を過ぎたものだけをexpiredとして消す', () => {
    const old = media({ expiresAt: daysAgo(1) });
    const fresh = media();
    const noExpiry = media({ expiresAt: null });
    const result = plan([fresh, old, noExpiry]);
    expect(result.actions).toHaveLength(1);
    expect(result.actions[0]).toMatchObject({ mediaId: old.mediaId, reason: 'expired' });
    expect(result.expiredCount).toBe(1);
    expect(result.lowSpaceCount).toBe(0);
  });

  it('ちょうど期限の時刻は、まだ消さない（過ぎたものだけ）', () => {
    expect(plan([media({ expiresAt: now })]).actions).toHaveLength(0);
    expect(plan([media({ expiresAt: new Date(now.getTime() - 1) })]).actions).toHaveLength(1);
  });

  it('保存した番組は、期限を過ぎていても消さない', () => {
    const kept = media({ expiresAt: daysAgo(30), kept: true });
    expect(plan([kept]).actions).toEqual([]);
  });

  it('expireを切れば、期限切れは消さない', () => {
    expect(plan([media({ expiresAt: daysAgo(1) })], { expire: false }).actions).toEqual([]);
  });

  it('期限切れは録画の古い順に並ぶ', () => {
    const a = media({ expiresAt: daysAgo(1), recordedFrom: daysAgo(3) });
    const b = media({ expiresAt: daysAgo(2), recordedFrom: daysAgo(10) });
    expect(ids(plan([a, b]))).toEqual([b.mediaId, a.mediaId]);
  });
});

describe('planRetention：空き容量', () => {
  const low = { freeBytes: 40 * GB, totalBytes: 1000 * GB }; // 4%、しきい値5%（50GB）

  it('しきい値を下回っていなければ、容量のためには消さない', () => {
    const result = plan([media()], { capacity: { freeBytes: 50 * GB, totalBytes: 1000 * GB } });
    expect(result.belowThreshold).toBe(false);
    expect(result.actions).toEqual([]);
  });

  it('しきい値に届かない分だけ消して、戻ったら止まる', () => {
    // 足りないのは10GB。2GB × 5本で戻る
    const list = Array.from({ length: 8 }, (_, i) => media({ recordedFrom: daysAgo(10 - i) }));
    const result = plan(list, { capacity: low });
    expect(result.belowThreshold).toBe(true);
    expect(result.actions).toHaveLength(5);
    expect(result.totalBytes).toBe(10 * GB);
    expect(result.shortfallBytes).toBe(0);
    expect(result.actions.every((a) => a.reason === 'low_space')).toBe(true);
    // 古いものから
    expect(ids(result)).toEqual(list.slice(0, 5).map((m) => m.mediaId));
  });

  it('画質によらず、録画の古い順（新しい番組が古い番組より先に消えない）', () => {
    const highOld = media({ quality: 'high', recordedFrom: daysAgo(20) });
    const stdOld = media({ quality: 'standard', recordedFrom: daysAgo(15) });
    const stdNew = media({ quality: 'standard', recordedFrom: daysAgo(2) });
    const longNew = media({ quality: 'long', recordedFrom: daysAgo(1) });
    const longOld = media({ quality: 'long', recordedFrom: daysAgo(9) });
    const result = plan([highOld, stdOld, stdNew, longNew, longOld], {
      capacity: { freeBytes: 0, totalBytes: 100 * GB }, // 5GB 戻す必要がある（2GB × 3 本）
    });
    expect(ids(result)).toEqual([highOld.mediaId, stdOld.mediaId, longOld.mediaId]);
  });

  it('期限切れを消した分を、空きに数えてから足りない分を決める', () => {
    // 足りないのは10GB。期限切れ2本（4GB）を引いて、あと6GB = 3本
    const expired = [media({ expiresAt: daysAgo(1) }), media({ expiresAt: daysAgo(2) })];
    const others = Array.from({ length: 6 }, (_, i) => media({ recordedFrom: daysAgo(10 - i) }));
    const result = plan([...others, ...expired], { capacity: low });
    expect(result.expiredCount).toBe(2);
    expect(result.lowSpaceCount).toBe(3);
    expect(result.actions.slice(0, 2).every((a) => a.reason === 'expired')).toBe(true);
  });

  it('期限切れだけでしきい値まで戻るなら、ほかは消さない', () => {
    const expired = Array.from({ length: 6 }, () => media({ expiresAt: daysAgo(1) }));
    const others = [media(), media()];
    const result = plan([...expired, ...others], { capacity: low });
    expect(result.expiredCount).toBe(6);
    expect(result.lowSpaceCount).toBe(0);
  });

  it('保存した番組は、容量が足りなくても消さない。足りない分はshortfallに出る', () => {
    const kept = Array.from({ length: 4 }, () => media({ kept: true, quality: 'long' }));
    const one = media({ quality: 'long' });
    const result = plan([...kept, one], { capacity: low });
    expect(ids(result)).toEqual([one.mediaId]);
    expect(result.shortfallBytes).toBe(8 * GB);
  });

  it('大きさが0か不明のものは、容量のためには消さない', () => {
    const zero = media({ sizeBytes: 0 });
    const unknown = media({ sizeBytes: null });
    expect(plan([zero, unknown], { capacity: low }).actions).toEqual([]);
  });

  it('容量が測れなければ（null）、容量のためには消さない', () => {
    expect(plan([media()], { capacity: null }).actions).toEqual([]);
    expect(plan([media()], { capacity: { freeBytes: 0, totalBytes: 0 } }).belowThreshold).toBe(
      false,
    );
  });

  it('除外した番組は対象にしない', () => {
    const first = media({ recordedFrom: daysAgo(9) });
    const second = media({ recordedFrom: daysAgo(8) });
    const result = plan([first, second], {
      capacity: { freeBytes: 49 * GB, totalBytes: 1000 * GB },
      excludeMediaIds: new Set([first.mediaId]),
    });
    expect(ids(result)).toEqual([second.mediaId]);
  });
});

describe('planRetention：上限', () => {
  it('上限を超えたら、期限切れ → 空き容量の順に切り、limitReachedを立てる', () => {
    const expired = Array.from({ length: 3 }, () => media({ expiresAt: daysAgo(1) }));
    const others = Array.from({ length: 5 }, () => media());
    const result = plan([...others, ...expired], {
      // 20GB戻す必要がある。期限切れの6GBを引いても、ほかの5本（10GB）を全部消す計算になる
      capacity: { freeBytes: 0, totalBytes: 400 * GB },
      maxDeletes: 4,
    });
    expect(result.actions).toHaveLength(4);
    expect(result.expiredCount).toBe(3);
    expect(result.lowSpaceCount).toBe(1);
    expect(result.limitReached).toBe(true);
    expect(result.skippedByLimit).toBeGreaterThan(0);
  });

  it('上限ちょうどならlimitReachedは立てない', () => {
    const expired = Array.from({ length: 3 }, () => media({ expiresAt: daysAgo(1) }));
    const result = plan(expired, { maxDeletes: 3 });
    expect(result.actions).toHaveLength(3);
    expect(result.limitReached).toBe(false);
  });

  it('上限が0なら何も消さない', () => {
    const result = plan([media({ expiresAt: daysAgo(1) })], { maxDeletes: 0 });
    expect(result.actions).toEqual([]);
    expect(result.limitReached).toBe(true);
  });
});

describe('isOverwriteRisk', () => {
  it('上書きまで2時間を切ったらtrue（過ぎていてもtrue）', () => {
    const at = (ms: number) => new Date(now.getTime() + ms);
    expect(isOverwriteRisk(at(3_600_000), now)).toBe(true);
    expect(isOverwriteRisk(at(2 * 3_600_000), now)).toBe(true);
    expect(isOverwriteRisk(at(2 * 3_600_000 + 1), now)).toBe(false);
    expect(isOverwriteRisk(at(-60_000), now)).toBe(true);
    expect(isOverwriteRisk(null, now)).toBe(false);
  });
});

describe('freePercent', () => {
  it('空きの割合を返し、全体が0ならnull', () => {
    expect(freePercent({ freeBytes: 50, totalBytes: 1000 })).toBe(5);
    expect(freePercent({ freeBytes: 0, totalBytes: 0 })).toBeNull();
  });
});

describe('planRetention：コピーした放送画質', () => {
  const low = { freeBytes: 40 * GB, totalBytes: 1000 * GB };

  it('空き容量のための削除では、同じ番組に変換済みがあるコピーした放送画質を、古い変換済みより先に消す', () => {
    const converted = media({ quality: 'long', recordedFrom: daysAgo(10), sizeBytes: 20 * GB });
    const copy = media({
      broadcast: true,
      hasConverted: true,
      quality: null,
      recordedFrom: daysAgo(1),
      sizeBytes: 20 * GB,
    });
    const result = plan([converted, copy], { capacity: low });
    expect(ids(result)).toEqual([copy.mediaId]);
    expect(result.actions[0]?.broadcast).toBe(true);
  });

  it('変換済みのない番組のDRは先にせず、画質・種類によらず録画の古い順に消す（DRのまま残す方式のD7）', () => {
    const oldConverted = media({ quality: 'high', recordedFrom: daysAgo(10), sizeBytes: 20 * GB });
    const newDrOnly = media({
      broadcast: true,
      quality: null,
      recordedFrom: daysAgo(1),
      sizeBytes: 20 * GB,
    });
    const result = plan([newDrOnly, oldConverted], { capacity: low });
    expect(ids(result)).toEqual([oldConverted.mediaId]);
    // 古さの順：DRのみの古い番組が、新しい変換済みより先
    const oldDrOnly = media({ broadcast: true, quality: null, recordedFrom: daysAgo(20) });
    const newConverted = media({ quality: 'long', recordedFrom: daysAgo(2), sizeBytes: 20 * GB });
    expect(ids(plan([newConverted, oldDrOnly], { capacity: low }))[0]).toBe(oldDrOnly.mediaId);
  });

  it('変換を待っている・変換中のDRは、古くても、ほかの候補をすべて消したあとに回す', () => {
    const converting = media({
      broadcast: true,
      converting: true,
      quality: null,
      recordedFrom: daysAgo(20),
      sizeBytes: 20 * GB,
    });
    const drOnly = media({
      broadcast: true,
      quality: null,
      recordedFrom: daysAgo(2),
      sizeBytes: 6 * GB,
    });
    const converted = media({ recordedFrom: daysAgo(1), sizeBytes: 6 * GB });
    expect(ids(plan([converting, drOnly, converted], { capacity: low }))).toEqual([
      drOnly.mediaId,
      converted.mediaId,
    ]);
    // ほかで足りなければ消す（空きを使い切らない）
    expect(ids(plan([converting, drOnly], { capacity: low }))).toEqual([
      drOnly.mediaId,
      converting.mediaId,
    ]);
  });

  it('期限を過ぎた、残していないコピーはexpiredとして消す。残しているコピーは消さない', () => {
    const copy = media({ broadcast: true, quality: null, expiresAt: daysAgo(1) });
    const keptCopy = media({ broadcast: true, quality: null, expiresAt: daysAgo(30), kept: true });
    const result = plan([copy, keptCopy]);
    expect(ids(result)).toEqual([copy.mediaId]);
    expect(result.actions[0]).toMatchObject({ reason: 'expired', broadcast: true });
  });
});
