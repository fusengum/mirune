import { describe, expect, it } from 'vitest';
import type { ChannelDraft } from '../components/settings/ChannelRecordingTable';
import {
  ALL_HOURS_MASK,
  applyHoursChoice,
  DEFAULT_HOUSEHOLD,
  NIGHT_HOURS_MASK,
  applyHousehold,
  differingChannels,
  differingNoteText,
  enableChannel,
  hoursChoiceOf,
  householdOf,
  maskOfChoice,
} from './settings-questions';

const ch = (over: Partial<ChannelDraft> = {}): ChannelDraft => ({
  timeshiftEnabled: true,
  ringDays: 2,
  quality: 'standard',
  retentionDays: 30,
  ringStorageId: 1,
  ...over,
});

describe('全体の値（全録する局の最も多い値）', () => {
  it('全録する局がなければ既定', () => {
    expect(householdOf([])).toEqual(DEFAULT_HOUSEHOLD);
    expect(householdOf([ch({ timeshiftEnabled: false, ringDays: 7 })])).toEqual(DEFAULT_HOUSEHOLD);
  });

  it('最も多い値を取り、全録しない局の値は数えない', () => {
    const channels = [
      ch({ ringDays: 3 }),
      ch({ ringDays: 3 }),
      ch({ ringDays: 1 }),
      ch({ timeshiftEnabled: false, ringDays: 7 }),
      ch({ timeshiftEnabled: false, ringDays: 7 }),
    ];
    expect(householdOf(channels).ringDays).toBe(3);
  });

  it('同数のときは、選択肢の並びで先のものを取る', () => {
    expect(householdOf([ch({ ringDays: 5 }), ch({ ringDays: 2 })]).ringDays).toBe(2);
    expect(householdOf([ch({ quality: 'long' }), ch({ quality: 'high' })]).quality).toBe('high');
  });
});

describe('局ごとに別の値にしている局の検出', () => {
  it('全体の値と違う、全録する局のみを返す', () => {
    const household = householdOf([ch(), ch(), ch({ ringDays: 1 })]);
    const channels = [
      ch(),
      ch(),
      ch({ ringDays: 1 }),
      ch({ timeshiftEnabled: false, ringDays: 5 }),
    ];
    expect(differingChannels(channels, household)).toHaveLength(1);
  });

  it('1.5日のように選択肢にない値も、違う局として数える', () => {
    const channels = [ch(), ch(), ch({ ringDays: 1.5 })];
    expect(differingChannels(channels, householdOf(channels)).map((c) => c.ringDays)).toEqual([
      1.5,
    ]);
  });

  it('文：1局と2局以上', () => {
    expect(differingNoteText([])).toBeNull();
    expect(differingNoteText(['NHK総合'])).toBe('NHK総合は、局ごとに別の値にしています。');
    expect(differingNoteText(['NHK総合', '日本テレビ'])).toBe(
      'NHK総合など2局は、局ごとに別の値にしています。',
    );
  });
});

describe('全体の値を変えたときに書く局・書かない局', () => {
  const drafts = new Map<number, ChannelDraft>([
    [1, ch()],
    [2, ch()],
    [3, ch({ ringDays: 1 })],
    [4, ch({ timeshiftEnabled: false, ringDays: 2 })],
  ]);
  const household = { ringDays: 2, quality: 'standard' as const, retentionDays: 30 };

  it('変える前の全体の値と同じだった局にのみ書き、違えてある局と全録しない局は変えない', () => {
    const next = applyHousehold(drafts, household, { ringDays: 5 });
    expect(next.get(1)?.ringDays).toBe(5);
    expect(next.get(2)?.ringDays).toBe(5);
    expect(next.get(3)?.ringDays).toBe(1);
    expect(next.get(4)?.ringDays).toBe(2);
  });

  it('値ごとに別々に判定する（日数だけ違える局は、画質の変更を受ける）', () => {
    const next = applyHousehold(drafts, household, { quality: 'high' });
    expect(next.get(3)?.quality).toBe('high');
    expect(next.get(3)?.ringDays).toBe(1);
  });

  it('元の表は変えない', () => {
    applyHousehold(drafts, household, { ringDays: 7 });
    expect(drafts.get(1)?.ringDays).toBe(2);
  });
});

describe('局の全録をオンにする', () => {
  it('全体の値を書き、録画先が決まっていなければ渡された録画先を使う', () => {
    const draft = ch({
      timeshiftEnabled: false,
      ringDays: 7,
      quality: 'long',
      retentionDays: 90,
      ringStorageId: null,
    });
    expect(enableChannel(draft, DEFAULT_HOUSEHOLD, 9)).toEqual({
      timeshiftEnabled: true,
      ringDays: 2,
      quality: 'standard',
      retentionDays: 30,
      ringStorageId: 9,
    });
    expect(enableChannel(ch({ ringStorageId: 3 }), DEFAULT_HOUSEHOLD, 9).ringStorageId).toBe(3);
  });
});

describe('残す時間帯の近道', () => {
  it('すべて、夜、自分で選ぶ（局がなければすべて）', () => {
    expect(hoursChoiceOf([])).toBe('all');
    expect(hoursChoiceOf([ALL_HOURS_MASK, ALL_HOURS_MASK])).toBe('all');
    expect(hoursChoiceOf([NIGHT_HOURS_MASK, NIGHT_HOURS_MASK])).toBe('night');
    expect(hoursChoiceOf([ALL_HOURS_MASK, NIGHT_HOURS_MASK])).toBe('custom');
    expect(hoursChoiceOf([0b1111])).toBe('custom');
  });

  it('近道が書く値は、すべて＝24ビットすべて、夜＝19時から翌1時', () => {
    expect(maskOfChoice('all')).toBe(16_777_215);
    const night = maskOfChoice('night');
    const hours = [...Array(24).keys()].filter((h) => (night >> h) % 2 === 1);
    expect(hours).toEqual([0, 19, 20, 21, 22, 23]);
  });
});

describe('同数に割れたとき、押した選択肢を選ぶ', () => {
  it('局ごとに違えてある局が残って同数になっても、最後に押した値が全体の値になる', () => {
    const channels = [
      ch({ ringDays: 7 }),
      ch({ ringDays: 7 }),
      ch({ ringDays: 2 }),
      ch({ ringDays: 2 }),
    ];
    // 押していないときは、選択肢の並びで先の値
    expect(householdOf(channels).ringDays).toBe(2);
    expect(householdOf(channels, { ringDays: 7 }).ringDays).toBe(7);
    // 押した値が同数に入っていなければ、並びで決める
    expect(householdOf(channels, { ringDays: 3 }).ringDays).toBe(2);
    // 多数派は押した値より優先する
    expect(householdOf([...channels, ch({ ringDays: 2 })], { ringDays: 7 }).ringDays).toBe(2);
  });
});

describe('残す時間帯の近道は全録する局にのみ書く', () => {
  it('外した局の値は変えない', () => {
    const masks = new Map([
      [1, 0b111],
      [2, 0b101],
      [3, 0b11],
    ]);
    const night = applyHoursChoice(masks, new Set([1, 3]), 'night');
    expect(night.get(1)).toBe(NIGHT_HOURS_MASK);
    expect(night.get(2)).toBe(0b101);
    expect(night.get(3)).toBe(NIGHT_HOURS_MASK);
    const all = applyHoursChoice(masks, new Set([2]), 'all');
    expect(all.get(2)).toBe(ALL_HOURS_MASK);
    expect(all.get(1)).toBe(0b111);
    expect(masks.get(2)).toBe(0b101);
  });
});
