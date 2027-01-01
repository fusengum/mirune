import { describe, expect, it } from 'vitest';
import { parseStorageMarkerMissing, storageMarkerMissingNotice } from './storage-marker-status';

describe('録画用のディスクが見つからない状態の読み取り', () => {
  it('種類の順に読み、知らない種類と数でない値は読み飛ばす', () => {
    expect(
      parseStorageMarkerMissing({ backup: '30', ring: '10', unknown: '5', archive: 'x' }),
    ).toEqual([
      { kind: 'ring', since: 10 },
      { kind: 'backup', since: 30 },
    ]);
    expect(parseStorageMarkerMissing({})).toEqual([]);
  });

  it('画面の文は、呼び名を並べ、確かめてほしいことを添える。なければnull', () => {
    expect(storageMarkerMissingNotice([])).toBeNull();
    expect(
      storageMarkerMissingNotice([
        { kind: 'ring', since: 1 },
        { kind: 'archive', since: 2 },
      ]),
    ).toBe(
      '録画用のディスクが見つかりません（全録の録画先、変換済みの番組の保存先）。ディスクの接続とマウントを確認してください。',
    );
  });
});
