import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listOrphanSets, purgeOrphanSet, readOrphanRecordIds } from './orphan-rings';

let root: string;
let storage: string;
let orphan: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'mirune-orphan-')));
  storage = join(root, 'server1');
  orphan = join(storage, 'orphan');
  await mkdir(orphan, { recursive: true });
});

afterEach(async () => {
  await chmod(orphan, 0o755).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

const put = (dir: string, name: string, body = 'x') => writeFile(join(dir, name), body);

describe('listOrphanSets：外した局のリングの組', () => {
  it('同じ局・同じ時刻のts-file、data-file、バックアップを1組にする。古い順', async () => {
    await put(orphan, '3273601024.ts.1794000100');
    await put(orphan, '3273601024.json.1794000100', '{}');
    await put(orphan, '3273601024.json.bak.1.1794000100');
    await put(orphan, '3273601024.json.bak.2.1794000100');
    await put(orphan, '3273601024.ts.1794000000');
    await put(orphan, '3273601025.ts.1794000050');
    const sets = await listOrphanSets(storage);
    expect(sets.map((s) => [s.serviceId, s.stampSec, s.files.length])).toEqual([
      [3273601024, 1794000000, 1],
      [3273601025, 1794000050, 1],
      [3273601024, 1794000100, 4],
    ]);
    const full = sets.find((s) => s.stampSec === 1794000100);
    expect(full?.tsFile).toBe(join(orphan, '3273601024.ts.1794000100'));
    expect(full?.dataFile).toBe(join(orphan, '3273601024.json.1794000100'));
  });

  it('時刻の印のない名前（有効なリング）、別のファイル、ディレクトリ、シンボリックリンクは数えない', async () => {
    await put(storage, '3273601024.ts');
    await put(orphan, '3273601024.ts');
    await put(orphan, 'readme.txt');
    await mkdir(join(orphan, '3273601024.ts.1794000000'));
    await put(root, 'real.ts');
    await symlink(join(root, 'real.ts'), join(orphan, '3273601025.ts.1794000000'));
    expect(await listOrphanSets(storage)).toEqual([]);
  });

  it('orphan/ がなければ空', async () => {
    expect(await listOrphanSets(join(root, 'none'))).toEqual([]);
  });
});

describe('readOrphanRecordIds', () => {
  it('data-fileのrecordsの番号を読む。壊れている・空・形が違うものはnull', async () => {
    await put(
      orphan,
      'a.json',
      JSON.stringify({ records: { '1794000000': {}, '1794003600': {} } }),
    );
    expect(await readOrphanRecordIds(join(orphan, 'a.json'))).toEqual(
      new Set([1794000000, 1794003600]),
    );
    await put(orphan, 'b.json', '');
    await put(orphan, 'c.json', '{ broken');
    await put(orphan, 'd.json', JSON.stringify({ other: 1 }));
    for (const name of ['b.json', 'c.json', 'd.json', 'nothing.json']) {
      expect(await readOrphanRecordIds(join(orphan, name))).toBeNull();
    }
  });
});

describe('purgeOrphanSet：削除はorphan/ の下の、時刻の印のついたリングのファイルのみ', () => {
  it('組のファイルをすべて削除し、ほかのファイル（有効なリング、別の組）は残す', async () => {
    await put(storage, '3273801040.ts', 'active');
    await put(storage, '3273801040.json', 'active');
    await put(orphan, '3273601024.ts.1794000000');
    await put(orphan, '3273601024.json.1794000000');
    await put(orphan, '3273601024.json.bak.1.1794000000');
    await put(orphan, '3273601025.ts.1794000000');
    const [set] = (await listOrphanSets(storage)).filter((s) => s.serviceId === 3273601024);
    if (set === undefined) throw new Error('組がない');

    expect(await purgeOrphanSet(root, set)).toEqual({ kind: 'removed', files: 3 });
    expect((await readdir(orphan)).sort()).toEqual(['3273601025.ts.1794000000']);
    expect((await readdir(storage)).sort()).toEqual(['3273801040.json', '3273801040.ts', 'orphan']);
  });

  it('有効なリングの名前（時刻の印がない）や、orphan/ の外のファイルを指す組は、何も削除せず拒む', async () => {
    await put(storage, '3273801040.ts', 'active');
    await put(orphan, '3273601024.ts.1794000000');
    const bad = await purgeOrphanSet(root, {
      dir: orphan,
      files: [join(orphan, '3273601024.ts.1794000000'), join(storage, '3273801040.ts')],
    });
    expect(bad.kind).toBe('rejected');
    expect((await readdir(orphan)).length).toBe(1);
    expect((await readdir(storage)).sort()).toEqual(['3273801040.ts', 'orphan']);

    // 名前がorphan/ の形でも、置き場（orphan/）の外にあれば拒む
    await mkdir(join(root, 'elsewhere'));
    await put(join(root, 'elsewhere'), '3273601024.ts.1794000000');
    const outside = await purgeOrphanSet(root, {
      dir: orphan,
      files: [join(root, 'elsewhere', '3273601024.ts.1794000000')],
    });
    expect(outside.kind).toBe('rejected');
    expect((await readdir(join(root, 'elsewhere'))).length).toBe(1);
  });

  it('リングのルートの外は拒む', async () => {
    await put(orphan, '3273601024.ts.1794000000');
    const result = await purgeOrphanSet(join(root, 'other-root'), {
      dir: orphan,
      files: [join(orphan, '3273601024.ts.1794000000')],
    });
    expect(result.kind).toBe('rejected');
    expect((await readdir(orphan)).length).toBe(1);
  });

  it('シンボリックリンクは消さない（外へ出る名前のリンクも）', async () => {
    await put(root, 'precious.ts', 'keep me');
    await symlink(join(root, 'precious.ts'), join(orphan, '3273601024.ts.1794000000'));
    const result = await purgeOrphanSet(root, {
      dir: orphan,
      files: [join(orphan, '3273601024.ts.1794000000')],
    });
    expect(result.kind).toBe('rejected');
    expect((await readdir(root)).includes('precious.ts')).toBe(true);
  });

  it('すでにファイルがなければ成功扱い（やり直せる）', async () => {
    const result = await purgeOrphanSet(root, {
      dir: orphan,
      files: [join(orphan, '3273601024.ts.1794000000')],
    });
    expect(result).toEqual({ kind: 'removed', files: 1 });
  });

  it.skipIf(process.getuid?.() === 0)(
    'orphan/ に書き込む権限がなければpermission（拒否ではなく、権限の問題として返す）',
    async () => {
      await put(orphan, '3273601024.ts.1794000000');
      await chmod(orphan, 0o555);
      const result = await purgeOrphanSet(root, {
        dir: orphan,
        files: [join(orphan, '3273601024.ts.1794000000')],
      });
      expect(result.kind).toBe('permission');
      await chmod(orphan, 0o755);
      expect((await readdir(orphan)).length).toBe(1);
    },
  );
});
