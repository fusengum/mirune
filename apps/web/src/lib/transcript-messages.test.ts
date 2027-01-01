import { describe, expect, it } from 'vitest';
import {
  blockedText,
  downloadEtaSec,
  downloadPercent,
  downloadSizeText,
  downloadSpeedText,
  etaText,
  failureReasonText,
  fetchFailureText,
  genreConfirmLines,
  genresSavedText,
  hoursText,
  progressMinutesText,
} from './transcript-messages';

const GB = 1_000_000_000;

describe('取得の進み', () => {
  const d = { doneBytes: 2.1 * GB, totalBytes: 4.8 * GB, bytesPerSec: 2_000_000 };

  it('割合は整数（切り捨て）、全体が分からなければnull', () => {
    expect(downloadPercent(d)).toBe(43);
    expect(downloadPercent({ ...d, doneBytes: d.totalBytes })).toBe(100);
    expect(downloadPercent({ ...d, totalBytes: 0 })).toBeNull();
  });

  it('残りの見込みは（全体−済み）÷速さ。速さか全体が分からなければnull', () => {
    expect(downloadEtaSec(d)).toBeCloseTo(1350);
    expect(downloadEtaSec({ ...d, bytesPerSec: 0 })).toBeNull();
    expect(downloadEtaSec({ ...d, totalBytes: 0 })).toBeNull();
    expect(downloadEtaSec({ ...d, doneBytes: d.totalBytes + 1 })).toBe(0);
  });

  it('残りの文は分と時間で言う', () => {
    expect(etaText(30)).toBe('残り1分未満');
    expect(etaText(23 * 60)).toBe('残り約23分');
    expect(etaText(3900)).toBe('残り約1時間5分');
    expect(etaText(7200)).toBe('残り約2時間');
  });

  it('大きさと速さ', () => {
    expect(downloadSizeText(d)).toBe('2.1 GB／4.8 GB');
    expect(downloadSpeedText(2_000_000)).toBe('約2 MB/秒');
    expect(downloadSpeedText(0)).toBeNull();
  });
});

describe('文言', () => {
  it('取得の失敗は、種類を言葉にして、生の文を表示しない', () => {
    expect(fetchFailureText('network')).toContain('インターネットに接続できません。');
    expect(fetchFailureText('space')).toContain('空き容量が不足しています。');
    expect(fetchFailureText('checksum')).toContain('壊れていました。');
    expect(fetchFailureText('lock')).toContain('問題が発生しました。');
    expect(fetchFailureText(null)).toContain('問題が発生しました。');
  });

  it('止まっている理由', () => {
    expect(blockedText('convert_waiting', null)).toContain('変換待ちの番組があるため');
    expect(blockedText('converting', null)).toContain('変換待ちの番組があるため');
    expect(blockedText('viewing', null)).toContain('番組を再生しているため');
    expect(blockedText('draining', null)).toContain('更新のため');
    expect(blockedText('window', { start: 1, end: 7 })).toBe(
      '変換を行う時間帯（1:00〜7:00）以外のため、文字起こしは待機中です。次は1:00から開始します。',
    );
    expect(blockedText('window', null)).toBe(
      '変換を行う時間帯以外のため、文字起こしは待機中です。',
    );
    expect(blockedText('なにか新しい理由', null)).toContain('ほかの処理を優先');
  });

  it('失敗した番組の理由は、2種類の文に写す', () => {
    expect(failureReasonText('ファイルがない')).toBe('番組の音声の読み取りに失敗しました。');
    expect(failureReasonText('asrが503')).toBe('文字起こしの途中で問題が発生しました。');
    expect(failureReasonText(null)).toBe('文字起こしの途中で問題が発生しました。');
  });

  it('数と時間', () => {
    expect(hoursText(38 * 3_600_000)).toBe('38');
    expect(hoursText(1_800_000)).toBe('0.5');
    expect(hoursText(0)).toBe('0');
    expect(progressMinutesText(38 * 60_000 + 5_000, 54 * 60_000)).toBe('38分／54分');
  });

  it('ジャンルを解除するときの確認の文', () => {
    expect(genreConfirmLines(['ドラマ', 'アニメ・特撮'], 312)).toEqual([
      '「ドラマ」「アニメ・特撮」を解除すると、このジャンルの番組（312件）は文字起こしした結果が削除され、音声では検索できなくなります。',
      'もう一度選択したときは、最初から文字起こしします。',
    ]);
    expect(genreConfirmLines(['ドラマ'], null)[0]).toContain('このジャンルの番組は');
    expect(genreConfirmLines(['ドラマ'], 0)[0]).toContain('このジャンルの番組は');
  });

  it('保存したあとの知らせ：外した、足した、両方、どちらもない', () => {
    expect(genresSavedText([1, 2], [1])).toBe(
      '保存しました。解除したジャンルの番組は文字起こしした結果が削除され、音声では検索できなくなります。',
    );
    expect(genresSavedText([1], [1, 2])).toBe(
      '保存しました。追加したジャンルの番組を、新しい番組から順に文字起こしします。',
    );
    expect(genresSavedText([1, 2], [2, 3])).toContain('解除したジャンル');
    expect(genresSavedText([1, 2], [2, 3])).toContain('追加したジャンル');
    expect(genresSavedText([1], [1])).toBe('保存しました。');
  });
});
