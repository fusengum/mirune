import { describe, expect, it } from 'vitest';
import type { CmMachine } from './cm-status';
import {
  CM_DETECT_STAGES,
  type CmGateInput,
  cmDetectWaitingReason,
  cmFailureReasonLabels,
  cmLogoWaitingReason,
  cmMismatchText,
  cmWaitingText,
  cmWaitingTone,
  detectStep,
  detectWaitingText,
  keepCopyPendingText,
  logoScenesText,
  logoStageText,
  logoWaitingText,
  stepText,
} from './processing-status-messages';

const machine = (overrides: Partial<CmMachine> = {}): CmMachine => ({
  name: 'server',
  label: 'このマシン（録画サーバー）',
  available: true,
  windowStart: null,
  windowEnd: null,
  ...overrides,
});

const gate = (overrides: Partial<CmGateInput> = {}): CmGateInput => ({
  draining: false,
  urgentWaiting: 0,
  cmLogoBusy: false,
  transcodes: {},
  ...overrides,
});

describe('cmDetectWaitingReason', () => {
  const base = { waiting: 3, active: 0, machines: [machine()], gate: gate(), hour: 12 };

  it('待ちがなければnull', () => {
    expect(cmDetectWaitingReason({ ...base, waiting: 0 })).toBeNull();
  });

  it('CMの位置を調べられるマシンがない・応答していない', () => {
    expect(cmDetectWaitingReason({ ...base, machines: [] })).toEqual({ kind: 'no-machine' });
    expect(cmDetectWaitingReason({ ...base, machines: [machine({ available: false })] })).toEqual({
      kind: 'machine-down',
    });
  });

  it('キューを読めなければ、マシンの有無より先は判定しない', () => {
    expect(cmDetectWaitingReason({ ...base, gate: null })).toBeNull();
  });

  it('更新の準備 → 急ぎの変換 → ロゴの解析の順', () => {
    expect(
      cmDetectWaitingReason({
        ...base,
        gate: gate({ draining: true, urgentWaiting: 1, cmLogoBusy: true }),
      }),
    ).toEqual({ kind: 'draining' });
    expect(
      cmDetectWaitingReason({ ...base, gate: gate({ urgentWaiting: 1, cmLogoBusy: true }) }),
    ).toEqual({ kind: 'urgent' });
    expect(cmDetectWaitingReason({ ...base, gate: gate({ cmLogoBusy: true }) })).toEqual({
      kind: 'cm-logo',
    });
  });

  it('すべてのマシンが変換を行う時間帯以外なら、時間帯と次の開始を添える', () => {
    const reason = cmDetectWaitingReason({
      ...base,
      machines: [machine({ windowStart: 1, windowEnd: 7 })],
    });
    expect(reason).toEqual({ kind: 'outside-window', windows: ['1:00〜7:00'], nextStartHour: 1 });
    // 時間帯の中のマシンが1台でもあれば「以外」とは言わない
    expect(
      cmDetectWaitingReason({
        ...base,
        machines: [
          machine({ windowStart: 1, windowEnd: 7 }),
          machine({ name: 'enc2', windowStart: 10, windowEnd: 14 }),
        ],
      }),
    ).toBeNull();
  });

  it('時間帯の中のマシンがすべて視聴のための変換中なら視聴', () => {
    expect(cmDetectWaitingReason({ ...base, gate: gate({ transcodes: { server: 1 } }) })).toEqual({
      kind: 'viewing',
    });
    // 空いているマシンがあれば視聴とは言わない
    expect(
      cmDetectWaitingReason({
        ...base,
        machines: [machine(), machine({ name: 'enc2' })],
        gate: gate({ transcodes: { server: 1 } }),
      }),
    ).toBeNull();
  });

  it('空いているマシンが同時に調べる数に達していれば、その数を伝える（書かれていないマシンは1本）', () => {
    expect(cmDetectWaitingReason({ ...base, active: 1 })).toEqual({ kind: 'at-limit', limit: 1 });
    expect(
      cmDetectWaitingReason({ ...base, active: 1, machines: [machine(), machine({ name: 'b' })] }),
    ).toBeNull();
    // 空いているときは2本（encoderが書いた数）
    expect(
      cmDetectWaitingReason({ ...base, active: 1, gate: gate({ slots: { server: 2 } }) }),
    ).toBeNull();
    expect(
      cmDetectWaitingReason({ ...base, active: 2, gate: gate({ slots: { server: 2 } }) }),
    ).toEqual({ kind: 'at-limit', limit: 2 });
    // 止めている（0）マシンも、ここまで来れば1本として数える（視聴などの理由は先に出す）
    expect(
      cmDetectWaitingReason({ ...base, active: 1, gate: gate({ slots: { server: 0 } }) }),
    ).toEqual({ kind: 'at-limit', limit: 1 });
  });

  it('空きがあるのに待っていて、変換が動作しているか待っていれば、変換のあとに調べると伝える', () => {
    expect(cmDetectWaitingReason({ ...base, gate: gate({ convertPending: 2 }) })).toEqual({
      kind: 'after-convert',
    });
    expect(cmWaitingText({ kind: 'after-convert' }, 'detect')).toBe(
      '変換中・変換待ちの番組は、変換の完了後にCM解析を行います。',
    );
    expect(cmWaitingText({ kind: 'at-limit', limit: 2 }, 'detect')).toBe(
      'CM解析を同時に行う番組数（2本）に達しているため、残りの番組は待機中です。',
    );
  });
});

describe('cmLogoWaitingReason', () => {
  const base = { waiting: 1, active: 0, machines: [machine()], gate: gate() };

  it('解析しているロゴがあるか、待ちがなければnull', () => {
    expect(cmLogoWaitingReason({ ...base, active: 1 })).toBeNull();
    expect(cmLogoWaitingReason({ ...base, waiting: 0 })).toBeNull();
  });

  it('時間帯とロゴの解析の鍵には従わず、急ぎの変換と更新の準備を待つ', () => {
    expect(
      cmLogoWaitingReason({ ...base, machines: [machine({ windowStart: 1, windowEnd: 7 })] }),
    ).toBeNull();
    expect(cmLogoWaitingReason({ ...base, gate: gate({ cmLogoBusy: true }) })).toBeNull();
    expect(cmLogoWaitingReason({ ...base, gate: gate({ urgentWaiting: 2 }) })).toEqual({
      kind: 'urgent',
    });
    expect(cmLogoWaitingReason({ ...base, gate: gate({ draining: true }) })).toEqual({
      kind: 'draining',
    });
    expect(cmLogoWaitingReason({ ...base, machines: [] })).toEqual({ kind: 'no-machine' });
  });
});

describe('cmWaitingText', () => {
  it('待っているものと理由を、利用者の言葉で書く', () => {
    expect(
      cmWaitingText(
        { kind: 'outside-window', windows: ['1:00〜7:00'], nextStartHour: 1 },
        'detect',
      ),
    ).toBe(
      '変換を行う時間帯（1:00〜7:00）以外のため、CM解析は待機中です。次は1:00から開始します。DR（放送画質）がまもなく上書きされる番組は、時間帯に関係なく解析します。',
    );
    expect(cmWaitingText({ kind: 'urgent' }, 'logo')).toBe(
      'DR（放送画質）がまもなく上書きされる番組の変換を先に行っているため、ロゴの解析は待機中です。',
    );
    expect(cmWaitingText({ kind: 'viewing' }, 'detect')).toContain('視聴が終了すると開始します。');
  });

  it('マシンの問題のみ注意の色', () => {
    expect(cmWaitingTone({ kind: 'machine-down' })).toBe('warn');
    expect(cmWaitingTone({ kind: 'no-machine' })).toBe('warn');
    expect(cmWaitingTone({ kind: 'viewing' })).toBe('plain');
  });
});

describe('detectStep', () => {
  it('手順の番号と文', () => {
    expect(detectStep('extract')).toEqual({
      index: 1,
      total: CM_DETECT_STAGES.length,
      text: '録画データの取り出し中',
    });
    expect(detectStep('structure').index).toBe(CM_DETECT_STAGES.length);
    expect(detectStep(null)).toEqual({ index: 0, total: 5, text: 'CM解析の準備中' });
    expect(detectStep('unknown').index).toBe(0);
    expect(stepText(2, 5)).toBe('手順2／5');
  });
});

describe('ロゴの解析の文', () => {
  it('仕事の種類ごとの段階', () => {
    const none = { stage: null, recording: null, recordings: null };
    expect(logoStageText({ kind: 'logo-frames', ...none })).toBe('ロゴ候補の場面の準備中');
    expect(logoStageText({ kind: 'logo-scan', ...none })).toBe('ロゴの解析中');
    expect(logoStageText({ kind: 'logo-scan', ...none, stage: 'all-frames' })).toContain(
      'すべての場面で再解析中',
    );
    expect(logoStageText({ kind: 'logo-check', stage: 'logo', recording: 2, recordings: 3 })).toBe(
      'ほかの録画で確認中（録画2本目／3本）',
    );
    expect(logoStageText({ kind: 'logo-other', ...none })).toBe('ロゴのデータの作成中');
  });

  it('場面の数と待ち', () => {
    expect(logoScenesText(120, 800)).toBe('利用できた場面：120枚（解析した場面：800枚）');
    expect(logoScenesText(null, 800)).toBeNull();
    expect(logoWaitingText(0, 1)).toBeNull();
    expect(logoWaitingText(1, 1)).toBe('ほかに1局のロゴが、解析の順番待ちです。');
    expect(logoWaitingText(2, 0)).toBe('2局のロゴが、解析の順番待ちです。');
  });
});

describe('ほかの文', () => {
  it('待ち・注意・残す準備', () => {
    expect(detectWaitingText(0, 0)).toBe('CM解析の順番待ちの番組はありません。');
    expect(detectWaitingText(4, 1)).toBe('ほかに4本の番組が、CM解析の順番待ちです。');
    expect(cmMismatchText(['こもれびテレビ', 'ほしぞら放送'])).toBe(
      'こもれびテレビ、ほしぞら放送の透かしロゴが一致していない可能性があります。局がロゴを変更した場合は、設定の「CMスキップ」で作成し直してください。',
    );
    expect(keepCopyPendingText(0, 0)).toBeNull();
    expect(keepCopyPendingText(2, 0)).toBe('2本の番組が、DR（放送画質）を残す準備中です。');
    expect(keepCopyPendingText(2, 1)).toContain('ほかに2本');
  });

  it('分からなかった理由に、内部の名前を表示しない', () => {
    for (const label of Object.values(cmFailureReasonLabels)) {
      expect(label).not.toMatch(/[a-z_]{4,}/);
    }
  });
});
