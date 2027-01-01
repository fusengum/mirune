import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETUP_STATE,
  LAST_STEP,
  SETUP_STEPS,
  type SetupState,
  assumeSetupFromExisting,
  canOpenStep,
  completeSetup,
  decideSetupGate,
  legacyStepToCurrent,
  moveToStep,
  parseSetupState,
  stepBlockers,
} from './setup';

const inProgress: SetupState = {
  ...DEFAULT_SETUP_STATE,
  status: 'in_progress',
  step: 4,
  reached: 5,
};

describe('decideSetupGate（ウィザードを出すか）', () => {
  it('何も設定していなければウィザード（手順1）', () => {
    expect(decideSetupGate({ state: DEFAULT_SETUP_STATE, hasTimeshiftChannels: false })).toEqual({
      kind: 'setup',
      step: 1,
    });
  });

  it('途中なら、いま開いている手順から続ける', () => {
    expect(decideSetupGate({ state: inProgress, hasTimeshiftChannels: false })).toEqual({
      kind: 'setup',
      step: 4,
    });
  });

  it('途中で局の表に全録があっても（ありえないが）ウィザードを続ける', () => {
    expect(decideSetupGate({ state: inProgress, hasTimeshiftChannels: true }).kind).toBe('setup');
  });

  it('完了の印があれば出さない', () => {
    const done = completeSetup(inProgress, new Date('2026-11-08T00:00:00Z'));
    expect(done.completedAt).toBe('2026-11-08T00:00:00.000Z');
    expect(decideSetupGate({ state: done, hasTimeshiftChannels: false })).toEqual({ kind: 'done' });
  });

  it('印がなくても、管理コマンドで全録を始めた環境は設定済みとみなす', () => {
    expect(decideSetupGate({ state: DEFAULT_SETUP_STATE, hasTimeshiftChannels: true })).toEqual({
      kind: 'assume_done',
    });
    const assumed = assumeSetupFromExisting(DEFAULT_SETUP_STATE, new Date());
    expect(assumed.status).toBe('completed');
    expect(assumed.assumedFromExisting).toBe(true);
    expect(decideSetupGate({ state: assumed, hasTimeshiftChannels: true })).toEqual({
      kind: 'done',
    });
  });
});

describe('手順の移動', () => {
  it('先へ進むとreachedも進み、戻ってもreachedは戻らない', () => {
    const forward = moveToStep(DEFAULT_SETUP_STATE, 3);
    expect(forward).toMatchObject({ status: 'in_progress', step: 3, reached: 3 });
    const back = moveToStep(forward, 2);
    expect(back).toMatchObject({ step: 2, reached: 3 });
  });

  it('範囲の外は1〜7に丸める', () => {
    expect(moveToStep(DEFAULT_SETUP_STATE, 0).step).toBe(1);
    expect(moveToStep(DEFAULT_SETUP_STATE, 99).step).toBe(7);
    expect(moveToStep(DEFAULT_SETUP_STATE, Number.NaN).step).toBe(1);
  });

  it('一覧から直接開けるのは到達した手順まで', () => {
    expect(canOpenStep(5, inProgress)).toBe(true);
    expect(canOpenStep(6, inProgress)).toBe(false);
    expect(canOpenStep(0, inProgress)).toBe(false);
  });

  it('完了したあとに手順を動かしても完了のまま', () => {
    const done = completeSetup(inProgress, new Date());
    expect(moveToStep(done, 2).status).toBe('completed');
  });
});

describe('parseSetupState', () => {
  it('正しい形はそのまま', () => {
    expect(parseSetupState(inProgress)).toEqual(inProgress);
  });

  it('下書きが壊れていても手順の位置は保つ', () => {
    const parsed = parseSetupState({
      status: 'in_progress',
      layout: 2,
      step: 5,
      draft: { broken: true },
    });
    expect(parsed.step).toBe(5);
    expect(parsed.reached).toBe(5);
    expect(parsed.draft).toEqual(DEFAULT_SETUP_STATE.draft);
  });

  it('読めなければ既定', () => {
    expect(parseSetupState(null)).toEqual(DEFAULT_SETUP_STATE);
    expect(parseSetupState('x')).toEqual(DEFAULT_SETUP_STATE);
  });

  it('前のバージョンの下書き（残す時間帯の決め方がない）は「1日中残す」として読む', () => {
    const oldDraft: Record<string, unknown> = { ...DEFAULT_SETUP_STATE.draft };
    delete oldDraft.keepHoursMode;
    delete oldDraft.storeMode;
    const parsed = parseSetupState({ ...inProgress, draft: oldDraft });
    expect(parsed.draft.keepHoursMode).toBe('all');
    // 番組の残し方は、前の下書きでは未選択（null）
    expect(parsed.draft.storeMode).toBeNull();
  });
});

describe('前の並び（8手順。保存先が手順5）の進み具合の読み替え', () => {
  const legacyBase: Record<string, unknown> = { ...inProgress };
  delete legacyBase.layout;

  it('保存先より前の手順はそのまま、保存先は全録する局へ、それより後ろは1つ詰める', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(legacyStepToCurrent)).toEqual([1, 2, 3, 4, 4, 5, 6, 7]);
  });

  it('並びの印がない進み具合は、今の番号に読み替えて印を付ける', () => {
    const parsed = parseSetupState({ ...legacyBase, step: 6, reached: 7 });
    expect(parsed).toMatchObject({ layout: 2, step: 5, reached: 6 });
    // もう一度読んでも、さらに詰めない
    expect(parseSetupState(parsed)).toMatchObject({ step: 5, reached: 6 });
  });

  it('完了の印（手順8）は、完了のまま手順7として読む', () => {
    const parsed = parseSetupState({
      ...legacyBase,
      status: 'completed',
      step: 8,
      reached: 8,
      completedAt: '2026-11-08T05:00:00.000Z',
    });
    expect(parsed).toMatchObject({ status: 'completed', step: 7, reached: 7 });
    expect(decideSetupGate({ state: parsed, hasTimeshiftChannels: false })).toEqual({
      kind: 'done',
    });
  });

  it('下書きが壊れた前の並びの進み具合も、位置を読み替える', () => {
    const parsed = parseSetupState({ status: 'in_progress', step: 5, draft: { broken: true } });
    expect(parsed).toMatchObject({ step: 4, reached: 4 });
  });

  it('手順は7つで、保存先の手順はない', () => {
    expect(SETUP_STEPS.map((s) => s.label)).toEqual([
      'ようこそ',
      'チューナー',
      'チャンネルの検出',
      '全録する局と残す時間帯',
      '変換',
      '通知',
      '確認と開始',
    ]);
    expect(LAST_STEP).toBe(7);
  });
});

describe('stepBlockers（「次へ」を押したときに出す、進めない理由）', () => {
  it('そろっていれば何も返さない', () => {
    expect(stepBlockers(1, {})).toEqual([]);
    expect(
      stepBlockers(2, {
        tunerPlace: 'local',
        tunerCount: 4,
        timeshiftTunerCount: 4,
      }),
    ).toEqual([]);
    expect(stepBlockers(3, { channelCount: 9 })).toEqual([]);
    expect(stepBlockers(4, { timeshiftCount: 2, tunerPlanOk: true, storageReady: true })).toEqual(
      [],
    );
    expect(stepBlockers(5, {})).toEqual([]);
    expect(stepBlockers(6, {})).toEqual([]);
    expect(stepBlockers(7, {})).toEqual([]);
  });

  it('手順2：確認中、接続先を確認していない、チューナーがない、全録用が0本、予約・視聴用がない', () => {
    expect(stepBlockers(2, { tunerPlace: 'local', tunerChecking: true, tunerCount: 2 })).toEqual([
      'tuner_checking',
    ]);
    expect(stepBlockers(2, { tunerPlace: 'remote', remoteChecked: false })).toEqual([
      'remote_not_checked',
    ]);
    expect(stepBlockers(2, { tunerPlace: 'local', tunerCount: 0 })).toEqual(['no_tuner']);
    expect(
      stepBlockers(2, {
        tunerPlace: 'local',
        tunerCount: 4,
        timeshiftTunerCount: 0,
      }),
    ).toEqual(['no_timeshift_tuner']);
    // 予約・視聴用が0本でも進める
    expect(
      stepBlockers(2, {
        tunerPlace: 'remote',
        remoteChecked: true,
        tunerCount: 4,
        timeshiftTunerCount: 4,
      }),
    ).toEqual([]);
  });

  it('手順3：検出中、局がない', () => {
    expect(stepBlockers(3, { scanRunning: true, channelCount: 9 })).toEqual(['scan_running']);
    expect(stepBlockers(3, { channelCount: 0 })).toEqual(['no_channel']);
  });

  it('手順4：局がない、台数が足りない、保存先を確認できていない、DR（放送画質）が収まらない', () => {
    const ok = { timeshiftCount: 2, tunerPlanOk: true, storageReady: true };
    expect(stepBlockers(4, { ...ok, timeshiftCount: 0 })).toEqual(['no_timeshift_channel']);
    expect(stepBlockers(4, { ...ok, tunerPlanOk: false })).toEqual(['tuner_plan']);
    expect(stepBlockers(4, { ...ok, storageReady: false })).toEqual(['storage_not_ready']);
    expect(stepBlockers(4, { ...ok, ringShort: true })).toEqual(['ring_short']);
    // 番組の残し方は、選択するまで進めない（docs/design/dr-store.md D3）
    expect(stepBlockers(4, { ...ok, storeModeChosen: false })).toEqual(['store_mode_unset']);
    expect(stepBlockers(4, { ...ok, storeModeChosen: true })).toEqual([]);
  });

  it('手順6：「いま設定する」でURLがない', () => {
    expect(stepBlockers(6, { webhookInvalid: true })).toEqual(['webhook_invalid']);
  });
});
