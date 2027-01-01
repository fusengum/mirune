import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SUB_STORAGE_LIST_FILE, createStorageMarkerGuard } from '../../adapters/storage-marker';
import type { Deps } from './deps';
import { syncSubStorageMarkers } from './storage-mounts';

/*
 * 足した保存先（置き場所の根の下に登録した、別のディスク）の目印（docs/design/installer.md §17.6）。
 * DBは保存先の一覧だけを返す作り物、ファイルシステムの印（dev）は差し替える。
 */

let root: string;
let ringRoot: string;
let archiveRoot: string;
let stateDir: string;
/** パス（前方一致）ごとのdev。なければ根と同じ */
let devs: Record<string, number>;
let rows: { path: string; kind: 'ring' | 'archive' }[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mirune-sub-storage-'));
  ringRoot = join(root, 'ring');
  archiveRoot = join(root, 'archive');
  stateDir = join(root, 'state');
  await Promise.all(
    [ringRoot, archiveRoot, stateDir].map((dir) => mkdir(dir, { recursive: true })),
  );
  devs = {};
  rows = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const fsDev = (path: string): Promise<number | null> => {
  const key = Object.keys(devs)
    .filter((prefix) => path === prefix || path.startsWith(`${prefix}/`))
    .sort((a, b) => b.length - a.length)[0];
  return Promise.resolve(key === undefined ? 1 : (devs[key] ?? 1));
};

function guard() {
  return createStorageMarkerGuard({
    kinds: [],
    installId: 'abc',
    roots: { ring: ringRoot, archive: archiveRoot, backup: join(root, 'backup') },
    cacheMs: 0,
    subStorageListFile: join(stateDir, SUB_STORAGE_LIST_FILE),
  });
}

const deps = () =>
  ({
    db: { select: () => ({ from: () => ({ where: () => Promise.resolve(rows) }) }) },
    ringRoot,
    archiveRoot,
    mirakcStateDir: stateDir,
    fsDev,
    storageGuard: guard(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  }) as unknown as Deps;

const list = async () => readFile(join(stateDir, SUB_STORAGE_LIST_FILE), 'utf8').catch(() => null);

describe('足した保存先の目印', () => {
  it('根と別のディスクとしてつながっている保存先に目印を置き、一覧に入れる', async () => {
    const disk2 = join(ringRoot, 'disk2');
    await mkdir(disk2);
    devs[disk2] = 7;
    rows = [{ path: disk2, kind: 'ring' }];
    await syncSubStorageMarkers(deps());
    const marker = await readFile(join(disk2, '.mirune-storage'), 'utf8');
    expect(marker).toContain('mirune_storage=1\n');
    expect(marker).toContain('kind=ring\n');
    expect(marker).toContain('install_id=abc\n');
    expect(await list()).toBe(`${disk2}\n`);
    expect(await guard().checkSubStorage(disk2)).toBe(true);
  });

  it('根と同じディスクの上のディレクトリ（外れて空になったものを含む）には、目印を置かず、一覧にも入れない', async () => {
    const folder = join(ringRoot, 'plain');
    await mkdir(folder);
    rows = [{ path: folder, kind: 'ring' }];
    await syncSubStorageMarkers(deps());
    expect(await list()).toBeNull();
    await expect(readFile(join(folder, '.mirune-storage'))).rejects.toThrow();
    // 一覧にないので、書いてよい（根の目印が守る）
    expect(await guard().checkSubStorage(folder)).toBe(true);
  });

  it('一覧にある保存先が外れて、目印が見えなくなったら、書いてはいけない。一覧からは外さない。戻れば書ける', async () => {
    const disk2 = join(archiveRoot, 'disk2');
    await mkdir(disk2);
    devs[disk2] = 7;
    rows = [{ path: disk2, kind: 'archive' }];
    await syncSubStorageMarkers(deps());
    // 外れた：目印のファイルが見えず、devも根と同じ
    const marker = await readFile(join(disk2, '.mirune-storage'), 'utf8');
    await rm(join(disk2, '.mirune-storage'));
    devs[disk2] = 1;
    await syncSubStorageMarkers(deps());
    expect(await list()).toBe(`${disk2}\n`);
    expect(await guard().checkSubStorage(disk2)).toBe(false);
    // 戻った
    await writeFile(join(disk2, '.mirune-storage'), marker);
    expect(await guard().checkSubStorage(disk2)).toBe(true);
  });

  it('別のインストールの目印は、有効としない', async () => {
    const disk2 = join(ringRoot, 'disk2');
    await mkdir(disk2);
    await writeFile(join(disk2, '.mirune-storage'), 'mirune_storage=1\ninstall_id=other\n');
    rows = [{ path: disk2, kind: 'ring' }];
    await syncSubStorageMarkers(deps());
    expect(await list()).toBeNull();
  });

  it('保存先の登録が外れたら、一覧からも外す。根そのもの・根の外の保存先は対象にしない', async () => {
    const disk2 = join(ringRoot, 'disk2');
    await mkdir(disk2);
    devs[disk2] = 7;
    rows = [
      { path: disk2, kind: 'ring' },
      { path: ringRoot, kind: 'ring' },
      { path: join(root, 'elsewhere'), kind: 'ring' },
    ];
    await syncSubStorageMarkers(deps());
    expect(await list()).toBe(`${disk2}\n`);
    rows = [];
    await syncSubStorageMarkers(deps());
    expect(await list()).toBe('');
  });
});
