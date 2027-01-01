import { describe, expect, it } from 'vitest';
import type { SignalDaySummary } from '@mirune/shared/domain';
import {
  SIGNAL_GOOD_TEXT,
  signalAlertText,
  scrambleCellText,
  signalCellFullText,
  signalCellText,
  signalNoticeText,
} from './signal-status-messages';

/** 内部用語と前の言い方（docs/design/ui-wording.md §3）。画面にも出さない */
const FORBIDDEN = /TEI|\bCC|パケット|乱れ|受信の誤り|データの欠け|ring|mirakc/i;

const summary = (over: Partial<SignalDaySummary> = {}): SignalDaySummary => ({
  programs: 2,
  programIds: [11, 12],
  tei: 5000,
  ccErrors: 1800,
  scrambled: 0,
  cause: 'reception',
  worst: {
    programId: 1,
    programName: '番組',
    tei: 4000,
    ccErrors: 1000,
    durationMs: 3_600_000,
    perMinute: 83,
  },
  ...over,
});

const loss = summary({ programs: 1, tei: 0, ccErrors: 398, cause: 'loss' });

describe('局名', () => {
  it('全角の英数字は、ほかの画面と同じく半角にする', () => {
    expect(signalAlertText('ＢＳ１１イレブン', loss)).toMatch(/^BS11イレブンに今日、/);
  });
});

describe('件数の文', () => {
  it('スクランブルは、エラー・ドロップのあとに足す。0なら書かない', () => {
    expect(signalAlertText('日テレ', summary({ scrambled: 20 }))).toContain(
      'エラー5000、ドロップ1800、スクランブル20です。',
    );
    expect(signalAlertText('日テレ', summary())).toContain('エラー5000、ドロップ1800です。');
  });

  it('スクランブルを足しても、画面に出せない言葉は混ざらず、局の状態の欄は変わらない', () => {
    const withScramble = summary({ scrambled: 20 });
    expect(signalAlertText('日テレ', withScramble)).not.toMatch(FORBIDDEN);
    expect(signalCellText({ signalToday: withScramble, signalWeek: withScramble })).toBe(
      signalCellText({ signalToday: summary(), signalWeek: summary() }),
    );
  });
});

describe('受信状態の欄', () => {
  it('基準を超えた番組がなければ「良好」', () => {
    expect(signalCellText({ signalToday: null, signalWeek: null })).toBe(SIGNAL_GOOD_TEXT);
  });

  it('今日と7日間の番組の数を、どちらが多いかの言葉で出す', () => {
    expect(signalCellText({ signalToday: summary(), signalWeek: summary({ programs: 5 }) })).toBe(
      'エラーが多い番組 今日2本・7日間5本',
    );
    expect(signalCellText({ signalToday: loss, signalWeek: loss })).toBe(
      'ドロップが多い番組 今日1本・7日間1本',
    );
  });

  it('今日はなく、7日間のうちにあれば、今日は0本と書く', () => {
    expect(signalCellText({ signalToday: null, signalWeek: summary({ programs: 3 }) })).toBe(
      'エラーが多い番組 今日0本・7日間3本',
    );
  });
});

describe('今日の案内', () => {
  it('件数の内訳を添える。0の方は書かない', () => {
    expect(signalAlertText('日テレ１', summary())).toBe(
      '日テレ1に今日、エラーが多い番組が2本あります。エラー5000、ドロップ1800です。',
    );
    expect(signalAlertText('ＢＳ１１', loss)).toBe(
      'BS11に今日、ドロップが多い番組が1本あります。ドロップ398です。',
    );
  });

  it('確認する場所は、通知と同じ：エラーはアンテナ側、ドロップはマシンの負荷、ネットワーク越しはネットワーク', () => {
    expect(signalNoticeText('日テレ１', summary(), null)).toContain(
      'アンテナ、分配器、受信の設定を確認してください。',
    );
    expect(signalNoticeText('ＢＳ１１', loss, null)).toContain(
      'チューナーのあるマシンの負荷が高くなっていないか、確認してください。',
    );
    expect(signalNoticeText('ＢＳ１１', loss, 'チューナーPC')).toContain(
      '「チューナーPC」とのネットワークと、そのマシンの負荷を確認してください。',
    );
    expect(signalNoticeText('日テレ１', summary(), 'チューナーPC')).toContain(
      '「チューナーPC」側のアンテナ、分配器、受信の設定を確認してください。',
    );
  });

  it('ですます調で閉じ、内部用語や「乱れ」を出さない', () => {
    for (const text of [
      signalAlertText('日テレ１', summary()),
      signalNoticeText('ＢＳ１１', loss, 'チューナーPC'),
      signalCellText({ signalToday: summary(), signalWeek: summary() }),
    ]) {
      expect(text).not.toMatch(FORBIDDEN);
    }
    expect(signalNoticeText('日テレ１', summary(), null)).toMatch(/ください。$/);
    expect(signalAlertText('日テレ１', summary())).toMatch(/です。$/);
  });
});

describe('スクランブルが残った番組の欄', () => {
  it('なければ出さない（良好の判定は変えない）', () => {
    expect(scrambleCellText({ scrambleToday: 0, scrambleWeek: 0 })).toBeNull();
    expect(
      signalCellFullText({
        signalToday: null,
        signalWeek: null,
        scrambleToday: 0,
        scrambleWeek: 0,
      }),
    ).toBe(SIGNAL_GOOD_TEXT);
  });

  it('今日と7日間の本数を、エラーが多い番組と同じ形で出す', () => {
    const text = scrambleCellText({ scrambleToday: 1, scrambleWeek: 3 });
    expect(text).toBe('スクランブルが残った番組 今日1本・7日間3本');
    expect(text).not.toMatch(FORBIDDEN);
    expect(text).not.toMatch(/ECM|TS|パケット/);
  });

  it('今日が0本でも、7日間にあれば出す', () => {
    expect(scrambleCellText({ scrambleToday: 0, scrambleWeek: 2 })).toBe(
      'スクランブルが残った番組 今日0本・7日間2本',
    );
  });
});
