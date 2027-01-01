import { describe, expect, it } from 'vitest';
import {
  blockedHasTranscriptLink,
  telopBlockedText,
  telopFailureReasonText,
  telopFetchFailureText,
  telopGenreConfirmLines,
  telopGenresSavedText,
  telopSceneCountText,
} from './telop-messages';

describe('止まっている理由', () => {
  it('音声の文字起こしを先に行っているときの文と、文字起こしの画面へのリンク', () => {
    expect(telopBlockedText('transcribing', null)).toBe(
      '音声の文字起こしを先に行っているため、テロップの読み取りは待機中です。文字起こし待ちの番組がなくなると、続きから再開します。',
    );
    expect(blockedHasTranscriptLink('transcribing')).toBe(true);
    expect(blockedHasTranscriptLink('converting')).toBe(false);
    expect(blockedHasTranscriptLink(null)).toBe(false);
  });

  it('ほかの理由は文字起こしと同じ形（言葉だけ「テロップの読み取り」）', () => {
    expect(telopBlockedText('converting', null)).toContain(
      '変換待ちの番組があるため、テロップの読み取りは待機中',
    );
    expect(telopBlockedText('viewing', null)).toContain(
      '番組を再生しているため、テロップの読み取りは待機中',
    );
    expect(telopBlockedText('draining', null)).toContain('更新のため、テロップの読み取りは待機中');
    expect(telopBlockedText('window', { start: 1, end: 7 })).toBe(
      '変換を行う時間帯（1:00〜7:00）以外のため、テロップの読み取りは待機中です。次は1:00から開始します。',
    );
    expect(telopBlockedText('window', null)).toBe(
      '変換を行う時間帯以外のため、テロップの読み取りは待機中です。',
    );
    expect(telopBlockedText('???', null)).toContain('ほかの処理を優先しているため');
  });
});

describe('取得の失敗と、番組の失敗の理由', () => {
  it('取得の失敗は種類を言葉に写し、生の文は表示しない', () => {
    expect(telopFetchFailureText('network')).toContain('インターネットに接続できません。');
    expect(telopFetchFailureText('space')).toContain('空き容量が不足');
    expect(telopFetchFailureText('checksum')).toContain('壊れていました');
    expect(telopFetchFailureText('lock')).toContain('取得中に問題が発生しました。');
    expect(telopFetchFailureText(null)).toContain('取得中に問題が発生しました。');
  });

  it('番組の失敗は、映像を読めなかった種類を分ける', () => {
    expect(telopFailureReasonText('ファイルがない')).toBe('番組の映像の読み取りに失敗しました。');
    expect(telopFailureReasonText('ffmpeg exited 1')).toBe('番組の映像の読み取りに失敗しました。');
    expect(telopFailureReasonText('GPUのメモリ不足')).toBe('読み取りの途中で問題が発生しました。');
    expect(telopFailureReasonText(null)).toBe('読み取りの途中で問題が発生しました。');
  });
});

describe('ジャンルの保存', () => {
  it('外すときの確認の文。数が分からない・0なら数を入れない', () => {
    expect(telopGenreConfirmLines(['バラエティ'], 96)).toEqual([
      '「バラエティ」を解除すると、このジャンルの番組（96件）は読み取った結果が削除され、テロップでは検索できなくなります。',
      'もう一度選択したときは、最初から読み取ります。',
    ]);
    expect(telopGenreConfirmLines(['バラエティ'], null)[0]).toContain('このジャンルの番組は');
    expect(telopGenreConfirmLines(['バラエティ'], 0)[0]).toContain('このジャンルの番組は');
  });

  it('保存したあとの知らせ：外した・足した・両方・どちらもなし', () => {
    expect(telopGenresSavedText([2, 5], [2])).toBe(
      '保存しました。解除したジャンルの番組は読み取った結果が削除され、テロップでは検索できなくなります。',
    );
    expect(telopGenresSavedText([2], [2, 5])).toBe(
      '保存しました。追加したジャンルの番組を、新しい番組から順に読み取ります。',
    );
    expect(telopGenresSavedText([2], [5])).toContain('削除され');
    expect(telopGenresSavedText([2], [5])).toContain('追加したジャンル');
    expect(telopGenresSavedText([2], [2])).toBe('保存しました。');
  });
});

describe('一覧の右の数', () => {
  it('場面の数。残らなかった番組は「テロップなし」', () => {
    expect(telopSceneCountText(128)).toBe('128場面');
    expect(telopSceneCountText(1_284)).toBe('1,284場面');
    expect(telopSceneCountText(0)).toBe('テロップなし');
  });
});
