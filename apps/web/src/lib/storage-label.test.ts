import { describe, expect, it } from 'vitest';
import { ringPlacementText, storageLabels, storageLocation } from './storage-label';

describe('storageLabels（保存先の呼び方）', () => {
  it('同じ種類が1つなら種類のみ。内部の名前（ring、archive）は出ない', () => {
    const labels = storageLabels([
      { id: 1, kind: 'ring', path: '/srv/mirune/ring' },
      { id: 2, kind: 'archive', path: '/srv/mirune/archive' },
    ]);
    expect(labels.get(1)).toBe('全録の録画先');
    expect(labels.get(2)).toBe('変換済みの保存先');
    for (const text of labels.values()) expect(text).not.toMatch(/ring|archive|server1/i);
  });

  it('DR（放送画質）のまま残すときは「残す番組の保存先」と呼ぶ', () => {
    const labels = storageLabels(
      [
        { id: 1, kind: 'ring', path: '/srv/mirune/ring' },
        { id: 2, kind: 'archive', path: '/srv/mirune/archive/main' },
        { id: 3, kind: 'archive', path: '/srv/mirune/archive/disk2', displayName: 'RAIDのHDD' },
      ],
      'dr',
    );
    expect(labels.get(1)).toBe('全録の録画先');
    expect(labels.get(2)).toBe('残す番組の保存先（main）');
    expect(labels.get(3)).toBe('RAIDのHDD');
  });

  it('複数なら末尾で分け、末尾が内部用語なら番号で分ける', () => {
    const labels = storageLabels([
      { id: 1, kind: 'ring', path: '/srv/mirune/ring/hdd0' },
      { id: 2, kind: 'ring', path: '/srv/mirune/ring/hdd1' },
      { id: 3, kind: 'archive', path: '/srv/mirune/archive' },
      { id: 4, kind: 'archive', path: '/mnt/nas/archive' },
    ]);
    expect(labels.get(1)).toBe('全録の録画先（hdd0）');
    expect(labels.get(2)).toBe('全録の録画先（hdd1）');
    expect(labels.get(3)).toBe('変換済みの保存先1');
    expect(labels.get(4)).toBe('変換済みの保存先2');
  });

  it('利用者が付けた名前があれば、それを呼び方にする。空白のみなら付けていないのと同じ', () => {
    const labels = storageLabels([
      { id: 1, kind: 'ring', path: '/srv/mirune/ring/hdd0', displayName: ' 録画用HDD ' },
      { id: 2, kind: 'ring', path: '/srv/mirune/ring/hdd1', displayName: '  ' },
      { id: 3, kind: 'archive', path: '/srv/mirune/archive', displayName: null },
    ]);
    expect(labels.get(1)).toBe('録画用HDD');
    expect(labels.get(2)).toBe('全録の録画先（hdd1）');
    expect(labels.get(3)).toBe('変換済みの保存先');
  });

  it('storageLocationは内部用語の末尾を使わない', () => {
    expect(storageLocation('/srv/mirune/ring')).toBeNull();
    expect(storageLocation('/srv/mirune/archive/')).toBeNull();
    expect(storageLocation('/srv/mirune/ring/hdd0')).toBe('hdd0');
    expect(storageLocation('/')).toBeNull();
  });
});

describe('全録する局の録画先の要約', () => {
  const labels = new Map([
    [1, '全録の録画先（hdd0）'],
    [2, '全録の録画先（hdd1）'],
  ]);
  const ch = (ringStorageId: number | null, timeshiftEnabled = true) => ({
    timeshiftEnabled,
    ringStorageId,
  });

  it('同じ録画先なら局の数と名前、1局なら名前のみ。全録しない局は数えない', () => {
    expect(ringPlacementText([ch(1), ch(1), ch(2, false)], labels)).toBe(
      '現在は2局とも「全録の録画先（hdd0）」です。',
    );
    expect(ringPlacementText([ch(1)], labels)).toBe('現在は「全録の録画先（hdd0）」です。');
  });

  it('録画先が分かれていれば録画先ごとに数え、決めていない局は「未設定」', () => {
    expect(ringPlacementText([ch(1), ch(2), ch(2), ch(null)], labels)).toBe(
      '現在は「全録の録画先（hdd0）」に1局、「全録の録画先（hdd1）」に2局、「未設定」に1局です。',
    );
    expect(ringPlacementText([ch(1, false)], labels)).toBeNull();
  });
});
