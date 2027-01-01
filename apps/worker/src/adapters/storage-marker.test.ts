import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  StorageMarkerMissingError,
  createStorageMarkerGuard,
  storageMarkerGuardFromEnv,
} from './storage-marker';

const INSTALL_ID = 'a'.repeat(32);
const marker = (extra = '') => `mirune_storage=1\nkind=archive\ninstall_id=${INSTALL_ID}\n${extra}`;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marker-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const roots = () => ({ ring: join(dir, 'ring'), archive: dir, backup: join(dir, 'backup') });

describe('storage marker guard', () => {
  it('確かめない種類は、目印がなくても書いてよい', async () => {
    const guard = createStorageMarkerGuard({ kinds: [], roots: roots() });
    expect(await guard.check('archive')).toBe(true);
    await expect(guard.assert('ring')).resolves.toBeUndefined();
  });

  it('確かめる種類は、目印がなければ書けない', async () => {
    const guard = createStorageMarkerGuard({ kinds: ['archive'], roots: roots() });
    expect(await guard.check('archive')).toBe(false);
    await expect(guard.assert('archive')).rejects.toBeInstanceOf(StorageMarkerMissingError);
    // 確かめない種類はそのまま
    expect(await guard.check('backup')).toBe(true);
  });

  it('目印があって、インストールの印が一致すれば書いてよい', async () => {
    await writeFile(join(dir, '.mirune-storage'), marker());
    const guard = createStorageMarkerGuard({
      kinds: ['archive'],
      installId: INSTALL_ID,
      roots: roots(),
    });
    expect(await guard.check('archive')).toBe(true);
  });

  it('別のインストールの目印は無効', async () => {
    await writeFile(join(dir, '.mirune-storage'), marker());
    const guard = createStorageMarkerGuard({
      kinds: ['archive'],
      installId: 'b'.repeat(32),
      roots: roots(),
    });
    expect(await guard.check('archive')).toBe(false);
  });

  it('インストールの印が空なら、行の一致は見ない。mirune_storage=1は要る', async () => {
    await writeFile(join(dir, '.mirune-storage'), 'kind=archive\n');
    const guard = createStorageMarkerGuard({ kinds: ['archive'], roots: roots() });
    expect(await guard.check('archive')).toBe(false);
    await writeFile(join(dir, '.mirune-storage'), 'mirune_storage=1\n');
    expect(await guard.check('archive')).toBe(true);
  });

  it('見つかった答えは短く覚え、期限が過ぎたら読み直す。見つからない答えは覚えない', async () => {
    let at = 1_000;
    const guard = createStorageMarkerGuard({
      kinds: ['archive'],
      roots: roots(),
      now: () => at,
      cacheMs: 5_000,
    });
    expect(await guard.check('archive')).toBe(false);
    await writeFile(join(dir, '.mirune-storage'), 'mirune_storage=1\n');
    expect(await guard.check('archive')).toBe(true);
    await rm(join(dir, '.mirune-storage'));
    at += 1_000;
    expect(await guard.check('archive')).toBe(true);
    at += 5_000;
    expect(await guard.check('archive')).toBe(false);
  });

  it('環境変数から作れる。MIRUNE_STORAGE_MARKERSが空ならどこも確かめない', () => {
    const env = {
      MIRUNE_RING_ROOT: join(dir, 'ring'),
      MIRUNE_ARCHIVE_ROOT: dir,
      MIRUNE_BACKUP_DIR: join(dir, 'backup'),
    };
    expect(storageMarkerGuardFromEnv(env).kinds).toEqual([]);
    const guard = storageMarkerGuardFromEnv({
      ...env,
      MIRUNE_STORAGE_MARKERS: 'ring, archive,unknown',
    });
    expect(guard.kinds).toEqual(['ring', 'archive']);
    expect(guard.markerPath('archive')).toBe(join(dir, '.mirune-storage'));
  });
});
