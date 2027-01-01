import { describe, expect, it } from 'vitest';
import { captionGenresSavedText, captionStatusText } from './caption-search-messages';
import { loadCaptionStatus } from './caption-status';

/* 設定の「字幕検索」と「処理の状況」の字幕の取り出しの文言 */

describe('保存したあとの知らせ', () => {
  it('変更していなければ「保存しました。」のみ', () => {
    expect(captionGenresSavedText([0, 3], [0, 3])).toBe('保存しました。');
  });

  it('解除したジャンルがあれば、字幕が削除される知らせを添える', () => {
    expect(captionGenresSavedText([0, 3, 11], [0, 3])).toBe(
      '保存しました。解除したジャンルの番組の字幕は削除され、字幕では検索できなくなります。',
    );
  });

  it('追加したジャンルがあれば、新しい番組から順に取り出す知らせを添える', () => {
    expect(captionGenresSavedText([0], [0, 3])).toBe(
      '保存しました。追加したジャンルの番組の字幕を、新しい番組から順に抽出します。',
    );
  });

  it('両方なら、2つの文を続ける', () => {
    expect(captionGenresSavedText([0, 3], [3, 5])).toBe(
      '保存しました。解除したジャンルの番組の字幕は削除され、字幕では検索できなくなります。追加したジャンルの番組の字幕を、新しい番組から順に抽出します。',
    );
  });
});

describe('処理の状況の1行', () => {
  it('待ちと実行中の数を1行で出す', () => {
    expect(captionStatusText({ waiting: 3, active: 1 })).toBe('待ち 3件・実行中 1件');
    expect(captionStatusText({ waiting: 0, active: 0 })).toBe('待ち 0件・実行中 0件');
  });

  it('キューの数から、待ち（待機・優先・あとに回した）と実行中を数え、実行中の録画を読む', async () => {
    const status = await loadCaptionStatus({
      getJobCounts: () => Promise.resolve({ active: 1, waiting: 2, prioritized: 1, delayed: 4 }),
      getJobs: () => Promise.resolve([{ data: { recordingId: 9 } }, { data: {} }, undefined]),
    });
    expect(status).toEqual({
      readable: true,
      waiting: 7,
      active: 1,
      current: [{ recordingId: 9, percent: null }],
    });
  });

  it('キューを読めなければ、読めなかったと分かるようにする', async () => {
    const status = await loadCaptionStatus({
      getJobCounts: () => Promise.reject(new Error('Redisに届かない')),
      getJobs: () => Promise.resolve([]),
    });
    expect(status).toEqual({ readable: false, waiting: 0, active: 0, current: [] });
  });
});
