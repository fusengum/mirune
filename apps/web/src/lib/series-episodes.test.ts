import { describe, expect, it } from 'vitest';
import { episodeTarget, episodeTitle } from './series-episodes';

describe('episodeTitle', () => {
  it('放送の番組情報に話数があれば、その表記', () => {
    expect(episodeTitle('連続ドラマ　第4話', { name: '連続ドラマ', episode: 4 })).toBe('第4話');
    expect(episodeTitle('連続ドラマ', { name: '連続ドラマ', episode: 12, lastEpisode: 12 })).toBe(
      '第12話（最終回）',
    );
  });

  it('話数がなければ番組名', () => {
    expect(episodeTitle('ニュース', null)).toBe('ニュース');
    expect(episodeTitle('ニュース', { name: 'ニュース' })).toBe('ニュース');
    expect(episodeTitle('ニュース', 'unexpected')).toBe('ニュース');
  });
});

describe('episodeTarget', () => {
  it('変換済みがあればその番号とサムネイルの有無', () => {
    expect(
      episodeTarget({
        media: [{ id: 7, hasThumbnail: true }],
        broadcast: [{ id: 9 }],
      }),
    ).toEqual({ mediaId: 7, hasThumbnail: true });
  });

  it('変換済みがなければDR（放送画質）の番号。サムネイルはない', () => {
    expect(episodeTarget({ media: [], broadcast: [{ id: 9 }] })).toEqual({
      mediaId: 9,
      hasThumbnail: false,
    });
  });

  it('DR（放送画質）のまま残した番組は、DRのサムネイルの有無を使う', () => {
    expect(episodeTarget({ media: [], broadcast: [{ id: 9, hasThumbnail: true }] })).toEqual({
      mediaId: 9,
      hasThumbnail: true,
    });
  });

  it('どちらもなければnull', () => {
    expect(episodeTarget({ media: [], broadcast: [] })).toBeNull();
  });
});
