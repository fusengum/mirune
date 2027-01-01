import { lstat, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listCmLogoDirs, removeCmLogoDir } from './cm-logo-files';
import { PathRejected } from './storage';

let base: string;
let archive: string;
let storage: string;
let outside: string;

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** <保存先>/cm-logos/<局>/<ロゴ>/ に画像を置く */
async function putLogo(
  channelId: number,
  logoId: number,
  files = ['frame-r0-00.jpg', 'logo-a1.png'],
) {
  const dir = join(storage, 'cm-logos', String(channelId), String(logoId));
  await mkdir(dir, { recursive: true });
  for (const file of files) await writeFile(join(dir, file), 'x');
  return dir;
}

const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof PathRejected ? error.code : 'other';
  }
};

beforeEach(async () => {
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-cm-logo-files-')));
  archive = join(base, 'archive');
  storage = join(archive, 'server1');
  outside = join(base, 'outside');
  await mkdir(storage, { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, 'precious.jpg'), 'keep');
  await writeFile(join(storage, 'program.ts'), 'keep');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('listCmLogoDirs', () => {
  it('数字の名前のディレクトリだけを挙げる。ファイル・数字でない名前・シンボリックリンクは挙げない', async () => {
    await putLogo(5, 10);
    await putLogo(5, 11);
    await putLogo(6, 12);
    await mkdir(join(storage, 'cm-logos', 'tmp', '3'), { recursive: true });
    await mkdir(join(storage, 'cm-logos', '5', 'notes'));
    await writeFile(join(storage, 'cm-logos', '5', '99'), 'file');
    await symlink(outside, join(storage, 'cm-logos', '7'));
    await symlink(outside, join(storage, 'cm-logos', '5', '13'));
    const found = await listCmLogoDirs(storage, [archive]);
    expect(found.sort((a, b) => a.logoId - b.logoId)).toEqual([
      { channelId: 5, logoId: 10 },
      { channelId: 5, logoId: 11 },
      { channelId: 6, logoId: 12 },
    ]);
  });

  it('cm-logosがなければ空。保存先が置き場の外なら拒む。cm-logosがシンボリックリンクなら拒む', async () => {
    expect(await listCmLogoDirs(storage, [archive])).toEqual([]);
    expect(await code(listCmLogoDirs(outside, [archive]))).toBe('invalid_path');
    await symlink(outside, join(storage, 'cm-logos'));
    expect(await code(listCmLogoDirs(storage, [archive]))).toBe('invalid_path');
  });
});

describe('removeCmLogoDir', () => {
  it('画像を消して置き場を消す。ほかのロゴ・cm-logos・保存先のほかのファイルは残す', async () => {
    const dir = await putLogo(5, 10);
    const sibling = await putLogo(5, 11);
    const channelDir = join(storage, 'cm-logos', '5');
    expect(await removeCmLogoDir(storage, [archive], { channelId: 5, logoId: 10 })).toBe('removed');
    expect(await exists(dir)).toBe(false);
    expect(await exists(join(sibling, 'logo-a1.png'))).toBe(true);
    expect(await exists(channelDir)).toBe(true);

    // 局の最後のロゴを消すと、局のディレクトリも消える。cm-logosは残る
    expect(await removeCmLogoDir(storage, [archive], { channelId: 5, logoId: 11 })).toBe('removed');
    expect(await exists(channelDir)).toBe(false);
    expect(await exists(join(storage, 'cm-logos'))).toBe(true);
    expect(await exists(join(storage, 'program.ts'))).toBe(true);
    // もうないものは、成功として扱う
    expect(await removeCmLogoDir(storage, [archive], { channelId: 5, logoId: 11 })).toBe('missing');
  });

  it('決まった名前でないファイル・ディレクトリが入っていれば、置き場を残す', async () => {
    const dir = await putLogo(5, 10, ['frame-r0-00.jpg', 'memo.txt']);
    await mkdir(join(dir, 'sub'));
    expect(await removeCmLogoDir(storage, [archive], { channelId: 5, logoId: 10 })).toBe('kept');
    expect((await readdir(dir)).sort()).toEqual(['memo.txt', 'sub']);
  });

  it('置き場の中のシンボリックリンクはたどらず、消さない', async () => {
    const dir = await putLogo(5, 10, ['logo-a1.png']);
    await symlink(join(outside, 'precious.jpg'), join(dir, 'frame-r0-00.jpg'));
    expect(await removeCmLogoDir(storage, [archive], { channelId: 5, logoId: 10 })).toBe('kept');
    expect(await exists(join(outside, 'precious.jpg'))).toBe(true);
    expect((await lstat(join(dir, 'frame-r0-00.jpg'))).isSymbolicLink()).toBe(true);
  });

  it('ロゴの置き場・局のディレクトリ・cm-logosが外を指すシンボリックリンクなら、触らずに拒む', async () => {
    await writeFile(join(outside, 'frame-r0-00.jpg'), 'keep');
    await mkdir(join(storage, 'cm-logos', '5'), { recursive: true });
    await symlink(outside, join(storage, 'cm-logos', '5', '10'));
    expect(await code(removeCmLogoDir(storage, [archive], { channelId: 5, logoId: 10 }))).toBe(
      'invalid_path',
    );

    await mkdir(join(outside, '11'));
    await writeFile(join(outside, '11', 'frame-r0-00.jpg'), 'keep');
    await symlink(outside, join(storage, 'cm-logos', '6'));
    expect(await code(removeCmLogoDir(storage, [archive], { channelId: 6, logoId: 11 }))).toBe(
      'invalid_path',
    );

    await rm(join(storage, 'cm-logos'), { recursive: true });
    await symlink(outside, join(storage, 'cm-logos'));
    expect(await code(removeCmLogoDir(storage, [archive], { channelId: 6, logoId: 11 }))).toBe(
      'invalid_path',
    );
    expect(await exists(join(outside, 'frame-r0-00.jpg'))).toBe(true);
    expect(await exists(join(outside, '11', 'frame-r0-00.jpg'))).toBe(true);
    expect(await exists(join(outside, 'precious.jpg'))).toBe(true);
  });

  it('番号が数字のidでなければ拒む（上の階層を消さない）', async () => {
    await putLogo(5, 10);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      expect(
        await code(removeCmLogoDir(storage, [archive], { channelId: bad, logoId: 10 })),
        String(bad),
      ).toBe('invalid_path');
      expect(
        await code(removeCmLogoDir(storage, [archive], { channelId: 5, logoId: bad })),
        String(bad),
      ).toBe('invalid_path');
    }
    expect(await exists(join(storage, 'cm-logos', '5', '10', 'logo-a1.png'))).toBe(true);
    expect(await exists(join(storage, 'program.ts'))).toBe(true);
  });

  it('保存先が置き場（MIRUNE_ARCHIVE_ROOT）の外なら拒む。相対パスも拒む', async () => {
    await mkdir(join(outside, 'cm-logos', '5', '10'), { recursive: true });
    await writeFile(join(outside, 'cm-logos', '5', '10', 'logo-a1.png'), 'keep');
    expect(await code(removeCmLogoDir(outside, [archive], { channelId: 5, logoId: 10 }))).toBe(
      'invalid_path',
    );
    expect(await code(removeCmLogoDir('server1', [archive], { channelId: 5, logoId: 10 }))).toBe(
      'invalid_path',
    );
    expect(await exists(join(outside, 'cm-logos', '5', '10', 'logo-a1.png'))).toBe(true);
  });
});
