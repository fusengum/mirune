import { describe, expect, it } from 'vitest';
import {
  isStorageMarkerValid,
  parseStorageMarkerFile,
  parseStorageMarkerKinds,
  storageMarkerMissingText,
} from './storage-marker';

const ID = 'a'.repeat(32);

describe('置き場所の目印', () => {
  it('MIRUNE_STORAGE_MARKERSは、空かないときはどこも確かめない。知らない種類は読み飛ばし、順は決まっている', () => {
    expect(parseStorageMarkerKinds(undefined)).toEqual([]);
    expect(parseStorageMarkerKinds('')).toEqual([]);
    expect(parseStorageMarkerKinds('backup, ring,x,ring')).toEqual(['ring', 'backup']);
    expect(parseStorageMarkerKinds('ring,archive,backup')).toEqual(['ring', 'archive', 'backup']);
  });

  it('KEY=VALUEの行を読む。空行とコメントは読み飛ばす', () => {
    expect(
      parseStorageMarkerFile('# c\nmirune_storage=1\n\nkind=ring\r\nhost_path=/a=b\n'),
    ).toEqual({
      mirune_storage: '1',
      kind: 'ring',
      host_path: '/a=b',
    });
  });

  it('有効なのは、mirune_storage=1があり、インストールの印が空でなければ一致するとき', () => {
    const content = `mirune_storage=1\nkind=ring\ninstall_id=${ID}\n`;
    expect(isStorageMarkerValid(content, ID)).toBe(true);
    expect(isStorageMarkerValid(content, 'b'.repeat(32))).toBe(false);
    expect(isStorageMarkerValid(content, undefined)).toBe(true);
    expect(isStorageMarkerValid(content, '')).toBe(true);
    expect(isStorageMarkerValid('kind=ring\n', undefined)).toBe(false);
    expect(isStorageMarkerValid('mirune_storage=1\n', ID)).toBe(false);
    expect(isStorageMarkerValid('mirune_storage=0\n', undefined)).toBe(false);
  });

  it('画面の文は呼び名を並べる', () => {
    expect(storageMarkerMissingText(['backup'])).toBe(
      '録画用のディスクが見つかりません（バックアップの保存先）。ディスクの接続とマウントを確認してください。',
    );
  });
});
