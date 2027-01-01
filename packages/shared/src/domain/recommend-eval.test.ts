import { describe, expect, it } from 'vitest';
import {
  evalKeyOf,
  evaluateRanking,
  rankBy,
  seededRandom,
  summarizeMetrics,
} from './recommend-eval';
import type { RecCandidate, RecView } from './recommend';

describe('evaluateRanking', () => {
  const ranking = Array.from({ length: 30 }, (_, i) => `u${i + 1}`);
  it('ヒット、再現率、順位の逆数を出す', () => {
    const m = evaluateRanking(ranking, new Set(['u2', 'u25']));
    expect(m).toEqual({ hit5: true, recall20: 0.5, mrr: (1 / 2 + 1 / 25) / 2, truth: 2 });
  });
  it('候補にない正解は数えず、全部なければnull', () => {
    expect(evaluateRanking(ranking, new Set(['x']))).toBeNull();
    expect(evaluateRanking(ranking, new Set(['u6', 'x']))?.hit5).toBe(false);
  });
});

describe('summarizeMetrics', () => {
  it('再生ごとの指標を平均する', () => {
    const s = summarizeMetrics([
      { hit5: true, recall20: 1, mrr: 1, truth: 1 },
      { hit5: false, recall20: 0, mrr: 0.1, truth: 3 },
    ]);
    expect(s).toEqual({ cases: 2, hit5: 0.5, recall20: 0.5, mrr: 0.55, truth: 4 });
    expect(summarizeMetrics([])).toBeNull();
  });
});

describe('rankBy', () => {
  const NOW = new Date('2026-11-20T03:00:00Z');
  const cand = (id: number, daysAgo: number, name = `番組${id}`): RecCandidate => ({
    programId: id,
    unitKey: `series:${id}`,
    groupKey: `g:${id}`,
    words: new Map(),
    normName: `n${id}`,
    name,
    channelName: '局',
    channelId: 1,
    startAt: new Date(NOW.getTime() - daysAgo * 86_400_000),
    durationMs: 30 * 60_000,
    hasSeries: true,
    genres: [{ lv1: 3, lv2: 1 }],
    watched: false,
    kept: false,
    reserved: false,
  });
  const input = {
    units: [],
    candidates: [cand(1, 3), cand(2, 1), cand(3, 2, '[新]新番組')],
    now: NOW,
  };
  it('新しい順', () => {
    expect(rankBy('newest', input)).toEqual(['g:2', 'g:3', 'g:1']);
  });
  it('でたらめな順は種が同じなら同じ、全部を含む', () => {
    const a = rankBy('random', { ...input, seed: 7 });
    expect(rankBy('random', { ...input, seed: 7 })).toEqual(a);
    expect([...a].sort()).toEqual(['g:1', 'g:2', 'g:3']);
    const r = seededRandom(1);
    expect(r()).toBeGreaterThanOrEqual(0);
  });
  it('今の方式と同じ候補：「よく視聴するシリーズ」に出る番組の回は、どの方式の順位にも入れない', () => {
    // 同じ番組のまとめ（g:1）の違う回を2回視聴した
    const view = (programId: number): RecView => ({
      programId,
      groupKey: 'g:1',
      seriesId: 1,
      channelId: 1,
      lv1: 3,
      name: '番組',
      at: NOW,
      liked: false,
      watched: true,
      routine: false,
      words: new Map(),
    });
    const withViews = { ...input, views: [view(101), view(102)] };
    for (const method of ['recommend', 'newest', 'random', 'baselineA'] as const) {
      expect(rankBy(method, withViews)).not.toContain('g:1');
      expect(rankBy(method, withViews)).toHaveLength(2);
    }
  });
  it('aと今の方式は、記録がなければ新番組が先頭', () => {
    expect(rankBy('baselineA', input)[0]).toBe('g:3');
    expect(rankBy('recommend', input)[0]).toBe('g:3');
  });
  it('正解の鍵は同じ番組のまとめの鍵', () => {
    expect(evalKeyOf(cand(1, 1))).toBe('g:1');
    expect(evalKeyOf({ ...cand(1, 1), groupKey: 'g:7' })).toBe('g:7');
  });
});
