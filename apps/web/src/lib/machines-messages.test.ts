import { describe, expect, it } from 'vitest';
import {
  CHANNELS_IMPORT_FAILED_TEXT,
  CHANNELS_IMPORT_LEAD,
  CHANNELS_IMPORT_LEAD_LOCAL,
  CHANNELS_IMPORT_LEAD_LOCAL_BUSY,
  CHANNELS_IMPORT_NOTE,
  CHANNELS_NO_PREVIOUS_TEXT,
  CHANNELS_NO_BSCS_NOTE,
  CHANNELS_SCAN_NONE_NOTE,
  LNB_DETECT_NOTE,
  LNB_TABLE_NOTE,
  channelsDetectedText,
  CHANNELS_NONE_TEXT,
  CHANNELS_PICK_HINT,
  CHANNELS_READ_FAILED_TEXT,
  HOST_STATUS_LABELS,
  HOST_STATUS_NOTE,
  MACHINES_LEAD,
  STORAGE_ADD_LEAD,
  STORAGE_LEAD,
  STORAGE_RENAME_NOTE,
  STORAGE_ADD_NOTE,
  SAVE_BAR_FIRST_NOTE,
  TUNERS_EDIT_LEAD,
  YIELD_CARD_NOTE,
  applyLine,
  changeCountText,
  decodeChangeText,
  minReserveChangeText,
  roleModeChangeText,
  tunerRoleChangeText,
  yieldChangeText,
  changeIssuesText,
  channelChoices,
  importedText,
  reserveLine,
  hostDeleteLines,
  tunersConfirmLines,
} from './machines-messages';

/** 画面の文の決まり：内部用語を出さず、文はですます調で「。」「？」で終わる */
function expectPlain(text: string) {
  expect(text).not.toMatch(/ring|mirakc|json|recorder|HEVC|TS\b|キュー|ジョブ/i);
  expect(/[。？]$/.test(text)).toBe(true);
}

describe('マシンとチューナーの文言', () => {
  it('説明と注記は文として閉じ、内部用語を表示しない', () => {
    for (const text of [
      MACHINES_LEAD,
      HOST_STATUS_NOTE,
      STORAGE_LEAD,
      STORAGE_ADD_LEAD,
      STORAGE_RENAME_NOTE,
      STORAGE_ADD_NOTE,
      SAVE_BAR_FIRST_NOTE,
      TUNERS_EDIT_LEAD,
      YIELD_CARD_NOTE,
    ]) {
      expectPlain(text);
    }
    expect(Object.values(HOST_STATUS_LABELS)).toEqual(['動作中', '停止中', '不明']);
  });

  it('変更を保存のバー：件数と、マシンごとの変更を1行ずつ表示する', () => {
    expect(changeCountText(2)).toBe('変更が2件あります');
    expect(yieldChangeText('Server2', true)).toBe('Server2：ほかの録画ソフトに譲る → オン');
    expect(decodeChangeText('Server2', '録画サーバーで復号する')).toBe(
      'Server2：復号する場所 → 録画サーバーで復号する',
    );
    expect(tunerRoleChangeText('Server1', 'チューナー1', '全録用')).toBe(
      'Server1：チューナー1の用途 → 全録用',
    );
    expect(roleModeChangeText(true)).toBe('チューナーの用途の決定方法 → 自動');
    expect(minReserveChangeText(1, 0)).toBe(
      '予約録画と視聴のために確保する台数 → 地デジ1台・BS・CS 0台',
    );
  });

  it('反映の説明：全録の設定が変わらなければ、途切れないと伝える', () => {
    expect(
      applyLine({ changes: false, restartsTimeshift: false, applyMode: 'now', scheduledAt: null }),
    ).toContain('録画は途切れません');
    expect(
      applyLine({ changes: true, restartsTimeshift: true, applyMode: 'now', scheduledAt: null }),
    ).toContain('数十秒から約85秒');
    const later = applyLine({
      changes: true,
      restartsTimeshift: true,
      applyMode: 'maintenance',
      scheduledAt: new Date('2026-11-08T19:00:00Z'),
    });
    expect(later).toContain('に反映します');
  });

  it('マシンの削除：使用していなければ登録の削除のみ、使用していれば設定が変わることを伝える', () => {
    const unused = hostDeleteLines({
      label: 'チューナーPC',
      inUse: false,
      warnings: [],
      apply: 'x',
    });
    expect(unused).toHaveLength(1);
    expect(unused[0]).toContain('チューナーPC');
    const used = hostDeleteLines({
      label: 'チューナーPC',
      inUse: true,
      warnings: [{ kind: 'detached', channelId: 1, channelName: '日テレ１' }],
      apply: '設定を今すぐ反映します。よろしいですか？',
    });
    expect(used).toHaveLength(3);
    expect(used[0]).toContain('全録または予約・視聴に使用されています');
    expect(used[1]).toContain('日テレ１');
    for (const line of used) expectPlain(line);
  });

  it('チューナーの保存の確認は、警告のあとに反映の説明を置く', () => {
    const lines = tunersConfirmLines({
      warnings: [{ kind: 'ring_moved', channelName: '日テレ１' }],
      apply: '反映の説明です。',
    });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('反映の説明です。');
  });

  it('保存できない理由は、画面の言葉にして並べる', () => {
    const text = changeIssuesText('この構成は保存できません。', [
      '全録用のチューナーが1台足りない（日テレ１）',
    ]);
    expect(text).toContain('この構成は保存できません。');
    expect(text).toContain('足りません');
    expectPlain(text);
    expect(changeIssuesText('この構成は保存できません。', [])).toBe('この構成は保存できません。');
  });
});

describe('局の取り込みの文言', () => {
  it('説明と案内は文として閉じ、内部用語を表示しない', () => {
    for (const text of [
      CHANNELS_IMPORT_LEAD,
      CHANNELS_IMPORT_LEAD_LOCAL,
      CHANNELS_IMPORT_LEAD_LOCAL_BUSY,
      CHANNELS_NO_PREVIOUS_TEXT,
      CHANNELS_SCAN_NONE_NOTE,
      CHANNELS_IMPORT_NOTE,
      CHANNELS_READ_FAILED_TEXT,
      CHANNELS_IMPORT_FAILED_TEXT,
      CHANNELS_NONE_TEXT,
      CHANNELS_PICK_HINT,
      CHANNELS_NO_BSCS_NOTE,
      LNB_DETECT_NOTE,
      LNB_TABLE_NOTE,
    ]) {
      expectPlain(text);
    }
    expect(CHANNELS_IMPORT_NOTE).toContain('全録は途切れません');
    expect(CHANNELS_IMPORT_LEAD_LOCAL).toContain('およそ6分');
    expect(CHANNELS_IMPORT_LEAD_LOCAL_BUSY).toContain(
      '全録が動作している間は、新しい局を検出できません',
    );
    expect(channelsDetectedText(new Date('2026-12-05T03:00:00Z'))).toBe('12/5（土）に検出');
  });

  it('選択肢：局がなければ、またはすべて取り込み済みなら選択できない', () => {
    const choices = channelChoices({
      total: { GR: 0, BS: 12, CS: 30 },
      added: { GR: 0, BS: 0, CS: 28 },
    });
    expect(choices).toEqual([
      { kind: 'GR', label: '地デジ', detail: '受信できる局はありません', selectable: false },
      { kind: 'BS', label: 'BS', detail: '12局（すべて取り込み済みです）', selectable: false },
      { kind: 'CS', label: 'CS', detail: '30局（新しく取り込む局：28局）', selectable: true },
    ]);
  });

  it('取り込みの結果：種類ごとの局数と全録がオフであること、予約・視聴の反映の時刻を伝える', () => {
    const base = {
      kind: 'import-channels' as const,
      added: { GR: 0, BS: 12, CS: 2 },
      existing: { GR: 0, BS: 0, CS: 0 },
    };
    const none = importedText({ ...base, reserve: { status: 'unchanged', scheduledAt: null } });
    expect(none).toBe('BS 12局、CS 2局を取り込みました。全録はオフです。');
    const scheduled = importedText({
      ...base,
      reserve: { status: 'scheduled', scheduledAt: '2026-11-08T19:00:00.000Z' },
    });
    expect(scheduled).toContain(
      '取り込んだ局は、11/9（月）04:00に予約・視聴の番組情報へ反映します。',
    );
    expectPlain(scheduled);
    const failed = reserveLine({ status: 'not_queued', scheduledAt: '2026-11-08T19:00:00.000Z' });
    expect(failed).toContain('開始できませんでした');
    expectPlain(failed ?? '');
    expect(
      importedText({
        kind: 'import-channels',
        added: { GR: 0, BS: 0, CS: 0 },
        existing: { GR: 0, BS: 3, CS: 0 },
        reserve: { status: 'unchanged', scheduledAt: null },
      }),
    ).toBe('新しく取り込んだ局はありませんでした。');
  });
});
