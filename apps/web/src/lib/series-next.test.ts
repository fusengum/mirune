import { describe, expect, it } from 'vitest';
import {
  type NextCandidate,
  pickNextEpisode,
  pickResumeEpisode,
  shouldAutoAdvance,
  skippedEpisodesText,
} from './series-next';

const at = (day: number) => new Date(Date.UTC(2026, 10, day, 12));
const ep = (programId: number, day: number, extra: Partial<NextCandidate> = {}): NextCandidate => ({
  programId,
  startAt: at(day),
  finished: false,
  episode: null,
  ...extra,
});
const now = { programId: 5, startAt: at(10) };

describe('pickNextEpisode', () => {
  it('放送が後で最も近い回を選ぶ（並びは入力によらない）', () => {
    expect(pickNextEpisode(now, [ep(9, 20), ep(7, 12), ep(8, 15)], false)?.programId).toBe(7);
  });
  it('次の回がなければnull', () => {
    expect(pickNextEpisode(now, [], false)).toBeNull();
  });
  it('古い回へは戻らず、自分自身も選ばない', () => {
    expect(pickNextEpisode(now, [ep(1, 3), ep(5, 10)], false)).toBeNull();
  });
  it('同じ時刻の2本は番号の小さい方から。自分より番号の小さい同時刻は戻らない', () => {
    expect(pickNextEpisode(now, [ep(8, 12), ep(7, 12)], false)?.programId).toBe(7);
    expect(pickNextEpisode(now, [ep(4, 10), ep(6, 10)], false)?.programId).toBe(6);
  });
  it('「視聴済みをとばす」がオンなら見終わった回をとばし、オフならとばさない', () => {
    const list = [ep(7, 12, { finished: true }), ep(8, 15)];
    expect(pickNextEpisode(now, list, true)?.programId).toBe(8);
    expect(pickNextEpisode(now, list, false)?.programId).toBe(7);
  });
  it('見ている途中の回（finishedでない）は、とばす設定でも選ぶ', () => {
    expect(pickNextEpisode(now, [ep(7, 12)], true)?.programId).toBe(7);
  });
  it('後の回がすべて視聴済みで、とばす設定ならnull', () => {
    expect(pickNextEpisode(now, [ep(7, 12, { finished: true })], true)).toBeNull();
  });
});

describe('skippedEpisodesText', () => {
  it('1話とんだとき', () => {
    expect(skippedEpisodesText(5, 7)).toBe('第6話は録画がありません。');
  });
  it('2話以上とんだとき', () => {
    expect(skippedEpisodesText(5, 8)).toBe('第6話〜第7話は録画がありません。');
  });
  it('続いているとき・話数が分からないとき・戻るときはnull', () => {
    expect(skippedEpisodesText(5, 6)).toBeNull();
    expect(skippedEpisodesText(null, 7)).toBeNull();
    expect(skippedEpisodesText(5, null)).toBeNull();
    expect(skippedEpisodesText(5, 3)).toBeNull();
  });
});

describe('shouldAutoAdvance', () => {
  it('操作がないまま3回続いたら、次は自動で始めない', () => {
    expect([0, 1, 2, 3, 4].map(shouldAutoAdvance)).toEqual([true, true, true, false, false]);
  });
});

describe('pickResumeEpisode', () => {
  it('見終わっていない最も古い回を選ぶ（並びは入力によらない）', () => {
    const list = [
      ep(9, 20),
      ep(7, 12, { finished: true }),
      ep(8, 15),
      ep(6, 11, { finished: true }),
    ];
    expect(pickResumeEpisode(list)?.programId).toBe(8);
  });
  it('全部が視聴済みなら、最も古い回', () => {
    const list = [ep(8, 15, { finished: true }), ep(7, 12, { finished: true })];
    expect(pickResumeEpisode(list)?.programId).toBe(7);
  });
  it('同じ時刻の2本は番号の小さい方。回がなければnull', () => {
    expect(pickResumeEpisode([ep(8, 12), ep(7, 12)])?.programId).toBe(7);
    expect(pickResumeEpisode([])).toBeNull();
  });
});
