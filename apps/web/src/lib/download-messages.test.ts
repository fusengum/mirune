import { describe, expect, it } from 'vitest';
import { downloadLogLine } from './download-log';
import { downloadOptionsOfGuide, hasDownloadOptions } from './download-options';
import {
  DOWNLOAD_BROADCAST_NOTE,
  DOWNLOAD_INTRO,
  DOWNLOAD_LABEL,
  DOWNLOAD_NO_RESUME_NOTE,
  DOWNLOAD_RECORDING_NOTE,
  DOWNLOAD_RESUME_NOTE,
  downloadChoiceLabels,
  downloadPartHeading,
  downloadMessageFor,
  downloadMessages,
  downloadStartedNote,
  formatFileSize,
} from './download-messages';

describe('downloadMessageFor', () => {
  it('APIのコードを利用者の言葉にする。知らないコードは状態から、それも分からなければ失敗の文言', () => {
    expect(downloadMessageFor('too_many_downloads')).toBe(downloadMessages.too_many_downloads);
    expect(downloadMessageFor('still_recording')).toBe(DOWNLOAD_RECORDING_NOTE);
    expect(downloadMessageFor(null, 503)).toBe(downloadMessages.too_many_downloads);
    expect(downloadMessageFor(null, 409)).toBe(downloadMessages.still_recording);
    expect(downloadMessageFor('bogus')).toBe(downloadMessages.failed);
    expect(downloadMessageFor(undefined, 502)).toBe(downloadMessages.failed);
  });
});

describe('画面の言葉の決まり', () => {
  const sentences = [
    DOWNLOAD_INTRO,
    DOWNLOAD_BROADCAST_NOTE,
    DOWNLOAD_RECORDING_NOTE,
    DOWNLOAD_RESUME_NOTE,
    DOWNLOAD_NO_RESUME_NOTE,
    ...Object.values(downloadMessages),
    downloadStartedNote(null),
    downloadStartedNote(7_520_000_000),
  ];
  const labels = [DOWNLOAD_LABEL, ...Object.values(downloadChoiceLabels)];

  it('案内はですます調で「。」で閉じ、ラベルは「。」を付けない', () => {
    for (const text of sentences) expect(text).toMatch(/(です|ます|ました|ません|ください|）)。$/);
    for (const text of labels) expect(text).not.toMatch(/[。？]$/);
  });

  it('内部の言葉を表示しない。「TS」はファイルの形式として「TSファイル」とだけ書く', () => {
    for (const text of [...sentences, ...labels]) {
      expect(text).not.toMatch(
        /ring|HEVC|mirakc|Range|ETag|recorder|セッション|ストリーム|キュー|ジョブ|エクスポート|書き出し/i,
      );
      expect(text.replaceAll('TSファイル', '')).not.toMatch(/TS/);
    }
  });

  it('「保存」「コピー」「バックアップ」で言い換えない', () => {
    for (const text of [...sentences, ...labels]) {
      expect(text).not.toMatch(/保存|コピー|バックアップ/);
    }
  });

  it('決定した呼び名', () => {
    expect(DOWNLOAD_LABEL).toBe('ダウンロード');
    expect(downloadChoiceLabels).toEqual({ converted: '変換済み', broadcast: 'DR（放送画質）' });
  });
});

describe('formatFileSize', () => {
  it.each([
    [0, '0 B'],
    [999, '999 B'],
    [1_000, '1 KB'],
    [1_500, '1.5 KB'],
    [752_000_000, '752 MB'],
    [1_400_000_000, '1.4 GB'],
    [7_520_000_000, '7.52 GB'],
    [12_345_000_000, '12.3 GB'],
    [123_456_000_000, '123 GB'],
    [3_000_000_000_000, '3 TB'],
  ])('%dバイトは %s', (bytes, text) => {
    expect(formatFileSize(bytes)).toBe(text);
  });

  it('負の数や数でないものは空', () => {
    expect(formatFileSize(-1)).toBe('');
    expect(formatFileSize(Number.NaN)).toBe('');
  });

  it('大きさが分かれば案内に添える', () => {
    expect(downloadStartedNote(7_520_000_000)).toBe('ダウンロードを開始しました（約7.52 GB）。');
    expect(downloadStartedNote(null)).toBe('ダウンロードを開始しました。');
  });
});

describe('downloadOptionsOfGuide', () => {
  it('録画中のDRはrecordingになる。なければnull', () => {
    const media = [
      { id: 1, status: 'recording' },
      { id: 2, status: 'ready' },
    ];
    expect(downloadOptionsOfGuide({ convertedMediaId: 2, broadcastMediaId: 1, media })).toEqual({
      converted: 2,
      broadcast: { mediaId: 1, recording: true },
    });
    expect(
      downloadOptionsOfGuide({ convertedMediaId: null, broadcastMediaId: null, media }),
    ).toEqual({ converted: null, broadcast: null });
    expect(
      hasDownloadOptions({ converted: null, broadcast: { mediaId: 3, recording: false } }),
    ).toBe(true);
    expect(hasDownloadOptions({ converted: null, broadcast: null })).toBe(false);
  });
});

describe('downloadLogLine', () => {
  it('利用者IDと実体の番号を1行のJSONで残す。名前は書かない', () => {
    const line = downloadLogLine(
      { userId: 7, mediaId: 42, source: 'broadcast', outcome: 'started', range: null },
      new Date('2026-11-08T00:00:00Z'),
    );
    expect(JSON.parse(line)).toEqual({
      event: 'download',
      at: '2026-11-08T00:00:00.000Z',
      userId: 7,
      mediaId: 42,
      source: 'broadcast',
      outcome: 'started',
      range: null,
    });
  });
});

describe('downloadPartHeading（録画ごとの見出し）', () => {
  it('頭の時刻と長さ。長さが分からなければ時刻だけ、頭が分からなければ「続き」', () => {
    const from = new Date('2026-11-05T21:16:00+09:00');
    expect(downloadPartHeading(from, 44 * 60_000)).toMatch(/^\d{1,2}:\d{2}から（44分）$/);
    expect(downloadPartHeading(from, null)).toMatch(/から$/);
    expect(downloadPartHeading(null, 600_000)).toBe('続き（10分）');
  });
});
