import { describe, expect, it } from 'vitest';
import {
  RECENT_LIMIT,
  historySummary,
  needsAttention,
  splitByAttention,
  splitRecent,
  storageSummary,
} from './status-view';

const base = { timeshiftEnabled: true, recording: true, signalToday: null, convertFailed: 0 };

describe('確認が必要な局', () => {
  it('録画が止まっている、エラーがある、変換に失敗した番組がある局のみ', () => {
    expect(needsAttention(base)).toBe(false);
    expect(needsAttention({ ...base, recording: false })).toBe(true);
    expect(needsAttention({ ...base, signalToday: { programs: 1 } })).toBe(true);
    expect(needsAttention({ ...base, convertFailed: 1 })).toBe(true);
    expect(needsAttention({ ...base, storeFailed: 1 })).toBe(true);
    expect(needsAttention({ ...base, storeFailed: 0 })).toBe(false);
  });

  it('変換待ち・残さない時間帯は注意にしない。全録していない局は対象外', () => {
    expect(needsAttention({ ...base, timeshiftEnabled: false, recording: false })).toBe(false);
  });

  it('並び順のまま2つに分ける', () => {
    const list = [
      { id: 1, ...base },
      { id: 2, ...base, recording: false },
      { id: 3, ...base },
      { id: 4, ...base, convertFailed: 2 },
    ];
    const { attention, normal } = splitByAttention(list);
    expect(attention.map((c) => c.id)).toEqual([2, 4]);
    expect(normal.map((c) => c.id)).toEqual([1, 3]);
  });
});

describe('長い一覧のたたみ方', () => {
  const items = Array.from({ length: 20 }, (_, i) => i);

  it('新しい数件だけ出し、残りを分ける', () => {
    const { shown, rest } = splitRecent(items);
    expect(shown).toEqual([0, 1, 2, 3, 4]);
    expect(shown).toHaveLength(RECENT_LIMIT);
    expect(rest).toHaveLength(15);
  });

  it('件数が足りていれば、残りは空（「すべて表示」を出さない）', () => {
    expect(splitRecent([1, 2, 3]).rest).toEqual([]);
    expect(splitRecent(items, 20).rest).toEqual([]);
  });
});

describe('たたんだ行の要約', () => {
  it('記録は件数と最新の1件', () => {
    expect(historySummary(20, { at: '11/15（日）03:14', title: '全録の録画が再開しました' })).toBe(
      '20件・最新 11/15（日）03:14 全録の録画が再開しました',
    );
    expect(historySummary(0, null)).toBe('記録はありません');
  });

  it('保存先は数と、空きが少ない保存先の数', () => {
    expect(storageSummary(4, 0)).toBe('4か所');
    expect(storageSummary(4, 1)).toBe('4か所・空きが少ない保存先が1つあります');
    expect(storageSummary(0, 0)).toBe('保存先が登録されていません');
  });
});
