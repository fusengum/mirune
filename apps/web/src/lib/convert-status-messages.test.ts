import { describe, expect, it } from 'vitest';
import type { ConvertMachine } from './convert-status';
import {
  CONVERT_CANCEL_DONE_TEXT,
  ENCODING_STARTING,
  SOURCE_CHECKING,
  cancelConfirmLines,
  isCheckingSource,
  stageText,
  etaText,
  failedText,
  finishedText,
  moreQueuedText,
  percentText,
  tookText,
  waitingReason,
  waitingText,
  waitingTone,
} from './convert-status-messages';

const machine = (over: Partial<ConvertMachine> = {}): ConvertMachine => ({
  label: 'このマシン（録画サーバー）',
  available: true,
  concurrency: 2,
  windowStart: null,
  windowEnd: null,
  ...over,
});

describe('percentText・etaText・tookText', () => {
  it('割合は整数に切り下げ、数と % のあいだは半角の空白', () => {
    expect(percentText(35.9)).toBe('35 %');
    expect(percentText(0)).toBe('0 %');
    expect(percentText(null)).toBeNull();
  });

  it('残りの目安は分と時間で書き、1分に満たなければ「まもなく完了」', () => {
    expect(etaText(null)).toBeNull();
    expect(etaText(20)).toBe('まもなく完了');
    expect(etaText(227)).toBe('あと約4分');
    expect(etaText(3_600)).toBe('あと約1時間');
    expect(etaText(3_900)).toBe('あと約1時間5分');
  });

  it('所要時間', () => {
    expect(tookText(null)).toBeNull();
    expect(tookText(30)).toBe('1分未満');
    expect(tookText(153)).toBe('3分');
    expect(tookText(3_900)).toBe('1時間5分');
    expect(finishedText('11/8（日）12:30', '3分')).toBe('11/8（日）12:30に完了（所要3分）');
    expect(finishedText('11/8（日）12:30', null)).toBe('11/8（日）12:30に完了');
  });

  it('件数の文', () => {
    expect(moreQueuedText(7)).toBe('ほか7本が変換待ちです。');
    expect(failedText(2)).toContain('2本');
  });
});

describe('waitingReason', () => {
  const base = { queuedCount: 3, activeCount: 0, hour: 12 };

  it('変換待ちがなければ理由はない', () => {
    expect(waitingReason({ ...base, queuedCount: 0, machines: [machine()] })).toBeNull();
  });

  it('変換マシンがない／応答していない', () => {
    expect(waitingReason({ ...base, machines: [] })).toEqual({ kind: 'no-machine' });
    expect(waitingReason({ ...base, machines: [machine({ available: false })] })).toEqual({
      kind: 'machine-down',
    });
  });

  it('変換を行う時間帯以外：時間帯と、次の開始時刻を添える', () => {
    const reason = waitingReason({
      ...base,
      machines: [machine({ windowStart: 1, windowEnd: 7 })],
    });
    expect(reason).toEqual({ kind: 'outside-window', windows: ['1:00〜7:00'], nextStartHour: 1 });
    expect(waitingText(reason!)).toBe(
      '変換を行う時間帯（1:00〜7:00）以外のため、変換待ちの番組は待機中です。次は1:00から変換を開始します。',
    );
    expect(waitingTone(reason!)).toBe('plain');
  });

  it('日をまたぐ時間帯でも判定できる（22〜6時の12時は以外）', () => {
    const reason = waitingReason({
      ...base,
      machines: [machine({ windowStart: 22, windowEnd: 6 })],
    });
    expect(reason).toMatchObject({ kind: 'outside-window', nextStartHour: 22 });
    expect(
      waitingReason({ ...base, hour: 23, machines: [machine({ windowStart: 22, windowEnd: 6 })] }),
    ).toBeNull();
  });

  it('複数のマシンは、1台でも時間帯の中にあれば時間帯以外とは言わない', () => {
    const machines = [
      machine({ windowStart: 1, windowEnd: 7 }),
      machine({ label: '変換マシン1', windowStart: 10, windowEnd: 14 }),
    ];
    expect(waitingReason({ ...base, machines })).toBeNull();
    const closed = waitingReason({ ...base, hour: 8, machines });
    // 8時から最も早く始まるのは10時の側。時間帯が2つあるときは範囲を書かない
    expect(closed).toEqual({
      kind: 'outside-window',
      windows: ['1:00〜7:00', '10:00〜14:00'],
      nextStartHour: 10,
    });
    expect(waitingText(closed!)).toBe(
      '変換を行う時間帯以外のため、変換待ちの番組は待機中です。次は10:00から変換を開始します。',
    );
  });

  it('応答していないマシンの時間帯は数えない', () => {
    expect(
      waitingReason({
        ...base,
        machines: [
          machine({ windowStart: 1, windowEnd: 7 }),
          machine({ available: false, windowStart: null, windowEnd: null }),
        ],
      }),
    ).toMatchObject({ kind: 'outside-window' });
  });

  it('同時に変換できる数に達している', () => {
    const reason = waitingReason({
      ...base,
      activeCount: 2,
      machines: [machine({ concurrency: 2 })],
    });
    expect(reason).toEqual({ kind: 'full', concurrency: 2 });
    expect(waitingText(reason!)).toBe(
      '同時に変換できる数（2本）に達しているため、残りの番組は待機中です。',
    );
    expect(
      waitingReason({ ...base, activeCount: 1, machines: [machine({ concurrency: 2 })] }),
    ).toBeNull();
  });

  it('マシンの問題は注意（warn）、ほかは通常の案内', () => {
    expect(waitingTone({ kind: 'machine-down' })).toBe('warn');
    expect(waitingTone({ kind: 'no-machine' })).toBe('warn');
    expect(waitingTone({ kind: 'full', concurrency: 1 })).toBe('plain');
  });
});

describe('取り出しが済んだあとの確認（extractingのまま割合が100）', () => {
  it('取り出しの割合が100のときだけ、確認の間とする', () => {
    expect(isCheckingSource('extracting', 100)).toBe(true);
    expect(isCheckingSource('extracting', 99.9)).toBe(false);
    expect(isCheckingSource('extracting', null)).toBe(false);
    // 変換や確認の段で100が来ても、取り出しの確認とは言わない
    expect(isCheckingSource('encoding', 100)).toBe(false);
    expect(isCheckingSource('verifying', 100)).toBe(false);
  });

  it('段階の文：取り出し → 確認（取り出し済み）→ 変換の開始 → 変換 → 確認', () => {
    expect(stageText('extracting', 40)).toBe('録画データの取り出し中');
    // 暗号のまま録られた録画を解き直している間。済んだら（100）確認の文に戻る
    expect(stageText('extracting', 40, true)).toBe('暗号の解除を再実行中');
    expect(stageText('extracting', 100, true)).toBe('録画データの確認中');
    expect(stageText('extracting', 100)).toBe(SOURCE_CHECKING);
    expect(SOURCE_CHECKING).toBe('録画データの確認中');
    expect(stageText('encoding', null)).toBe(ENCODING_STARTING);
    expect(stageText('encoding', 12)).toBe('映像の変換中');
    expect(stageText('verifying', null)).toBe('変換した映像の確認中');
  });
});

describe('cancelConfirmLines（変換の取り消しの確認）', () => {
  const now = new Date('2026-11-08T03:00:00Z');
  const hoursLater = (hours: number) => new Date(now.getTime() + hours * 3_600_000);

  it('番組名と、あとから変換を始められることを書く', () => {
    expect(
      cancelConfirmLines({ programName: 'シューイチ', overwriteAt: null, kept: false, now }),
    ).toEqual([
      '「シューイチ」の変換を取り消します。DR（放送画質）が残っているあいだは、あとから変換を開始できます。',
    ]);
    expect(CONVERT_CANCEL_DONE_TEXT).toBe('変換を取り消しました。');
  });

  it('DRが24時間以内に上書きされる見込みなら、再生できなくなることを添える', () => {
    const lines = cancelConfirmLines({
      programName: 'シューイチ',
      overwriteAt: hoursLater(5),
      kept: false,
      now,
    });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('上書きされる見込みです');
    expect(lines[1]).toContain('再生できなくなります');
    // 上書きが遠ければ添えない
    expect(
      cancelConfirmLines({ programName: 'A', overwriteAt: hoursLater(48), kept: false, now }),
    ).toHaveLength(1);
  });

  it('残した番組は、残す設定が変わらないことを添える', () => {
    const lines = cancelConfirmLines({ programName: 'A', overwriteAt: null, kept: true, now });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('残した番組のため、変換を取り消しても「残す」の設定は変わりません。');
  });
});
