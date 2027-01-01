import { describe, expect, it } from 'vitest';
import { groupSubChannels } from './sub-channels';

describe('groupSubChannels', () => {
  it('サブチャンネルは直前の同じ電波の主チャンネルの下に入る', () => {
    const groups = groupSubChannels([
      { id: 1, transportGroup: 'GR27', isSub: false },
      { id: 2, transportGroup: 'GR27', isSub: true },
      { id: 3, transportGroup: 'GR25', isSub: false },
      { id: 4, transportGroup: 'GR25', isSub: true },
      { id: 5, transportGroup: 'GR25', isSub: true },
      { id: 6, transportGroup: 'BSBS01_0', isSub: false },
    ]);
    expect(groups.map((g) => [g.main.id, g.subs.map((s) => s.id)])).toEqual([
      [1, [2]],
      [3, [4, 5]],
      [6, []],
    ]);
  });

  it('付け先の主チャンネルがなければ主チャンネルとして出す', () => {
    const groups = groupSubChannels([{ id: 2, transportGroup: 'GR27', isSub: true }]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.main.id).toBe(2);
  });
});
