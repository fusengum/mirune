import { describe, expect, it } from 'vitest';
import { hiddenKeys } from './recommend-hidden';

const cand = (unitKey: string, channelId: number, normName: string, groupKey = `g:${unitKey}`) => ({
  unitKey,
  groupKey,
  channelId,
  normName,
});

describe('おすすめに出さない：外す番組の鍵', () => {
  it('外した単位と、同じ局・同じ名前の別のシリーズ・別の単位をまとめて外す。局か名前が違えば外さない', () => {
    const keys = hiddenKeys(
      [{ unitKey: 'series:1', showKey: '10:深夜の音楽' }],
      [
        cand('series:1', 10, '深夜の音楽'),
        cand('series:2', 10, '深夜の音楽'),
        cand('program:3', 10, '深夜の音楽'),
        cand('series:4', 11, '深夜の音楽'),
        cand('series:5', 10, '朝の体操'),
      ],
    );
    expect([...keys].sort()).toEqual([
      'g:program:3',
      'g:series:1',
      'g:series:2',
      'program:3',
      'series:1',
      'series:2',
    ]);
  });

  it('外した番組と同じまとめの別の番組（名前の頭の共通部分で結ばれたもの）も外す', () => {
    const keys = hiddenKeys(
      [{ unitKey: 'series:1', showKey: '10:朝の体操' }],
      [cand('series:1', 10, '朝の体操', 'g:1'), cand('series:9', 10, '朝の体操特集', 'g:1')],
    );
    expect(keys.has('series:9')).toBe(false);
    expect(keys.has('g:1')).toBe(true);
  });

  it('名前が空（showKeyなし）なら、単位のキーのみで外す', () => {
    const keys = hiddenKeys(
      [{ unitKey: 'program:7', showKey: null }],
      [cand('program:7', 10, ''), cand('program:8', 10, '')],
    );
    expect([...keys].sort()).toEqual(['g:program:7', 'program:7']);
  });
});
