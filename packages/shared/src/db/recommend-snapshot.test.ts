import { describe, expect, it } from 'vitest';
import { SNAPSHOT_MAX_AGE_MS, SNAPSHOT_MIN_AGE_MS, snapshotIsStale } from './recommend-snapshot';

describe('おすすめを作り直す時期', () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it('結果がなければ作る', () => {
    expect(snapshotIsStale(null, null, now)).toBe(true);
  });
  it('30分たてば作る。それまでは作らない', () => {
    expect(snapshotIsStale(ago(SNAPSHOT_MAX_AGE_MS), null, now)).toBe(true);
    expect(snapshotIsStale(ago(SNAPSHOT_MAX_AGE_MS - 1), null, now)).toBe(false);
  });
  it('視聴の記録が変わったあとは、5分たてば作る（続けて来る変更をまとめる）', () => {
    const computed = ago(SNAPSHOT_MIN_AGE_MS);
    expect(snapshotIsStale(computed, ago(1000), now)).toBe(true);
    expect(snapshotIsStale(ago(SNAPSHOT_MIN_AGE_MS - 1), ago(1000), now)).toBe(false);
    // 記録が結果より前のままなら、5分たっても作らない
    expect(snapshotIsStale(computed, ago(SNAPSHOT_MIN_AGE_MS + 1000), now)).toBe(false);
  });
});
