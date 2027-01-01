import { describe, expect, it } from 'vitest';
import { type SearchChannelRow, groupSearchChannels, mergeSearchChannels } from './search-channels';

const row = (
  id: number,
  name: string,
  serviceId: number,
  over: Partial<SearchChannelRow> = {},
): SearchChannelRow => ({
  id,
  name,
  type: 'GR',
  networkId: 32736,
  serviceId,
  remoteControlKeyId: null,
  ...over,
});

describe('mergeSearchChannels（検索の局の選択肢）', () => {
  it('同じ放送網の同じ名前の局は1つにまとめ、主チャンネルを代表にする', () => {
    const merged = mergeSearchChannels([
      row(1, 'テレビ朝日', 1064, { remoteControlKeyId: 5 }),
      row(2, 'テレビ朝日', 1065, { remoteControlKeyId: 5 }),
      row(3, 'テレビ朝日', 1066, { remoteControlKeyId: 5 }),
      row(4, 'フジテレビ', 1056, { remoteControlKeyId: 8 }),
      row(6, 'NHK BS', 102, { type: 'BS', networkId: 4 }),
      row(5, 'NHK BS', 101, { type: 'BS', networkId: 4 }),
    ]);
    expect(merged).toEqual([
      { id: 1, name: 'テレビ朝日', type: 'GR', ids: [1, 2, 3] },
      { id: 4, name: 'フジテレビ', type: 'GR', ids: [4] },
      { id: 5, name: 'NHK BS', type: 'BS', ids: [6, 5] },
    ]);
  });

  it('選択肢を放送の種類でまとめる（地デジ、BS、CSの順。中は元の並びのまま）', () => {
    const merged = mergeSearchChannels([
      row(5, 'NHK BS', 101, { type: 'BS', networkId: 4 }),
      row(1, 'テレビ朝日', 1064, { remoteControlKeyId: 5 }),
      row(7, 'スポーツ局', 250, { type: 'CS', networkId: 7 }),
      row(4, 'フジテレビ', 1056, { remoteControlKeyId: 8 }),
    ]);
    expect(
      groupSearchChannels(merged).map((group) => [group.type, group.channels.map((c) => c.name)]),
    ).toEqual([
      ['GR', ['テレビ朝日', 'フジテレビ']],
      ['BS', ['NHK BS']],
      ['CS', ['スポーツ局']],
    ]);
  });

  it('別の放送網の同じ名前の局は別のままにし、3桁の番号を添える。内部の識別子は出さない', () => {
    const merged = mergeSearchChannels([
      row(1, 'NHK総合', 1024, { networkId: 32736, remoteControlKeyId: 1 }),
      row(2, 'NHK総合', 43008, { networkId: 32390, remoteControlKeyId: 3 }),
    ]);
    expect(merged.map((c) => c.name)).toEqual(['NHK総合（011）', 'NHK総合（031）']);
    expect(merged.map((c) => c.name).join('')).not.toMatch(/ch）|_/);
  });
});
