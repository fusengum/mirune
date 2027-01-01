import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathRejected, removeFileInside, resolveExistingFileInside } from './storage';

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-storage-')));
  root = join(base, 'archive');
  outside = join(base, 'outside');
  await mkdir(join(root, 'server1'), { recursive: true });
  await mkdir(outside);
  await writeFile(join(root, 'server1', 'a.ts'), 'x');
  await writeFile(join(outside, 'secret.ts'), 'x');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof PathRejected ? error.code : 'other';
  }
};

describe('resolveExistingFileInside', () => {
  it('置き場の下の通常ファイルは実パスを返す', async () => {
    await expect(resolveExistingFileInside(root, join(root, 'server1', 'a.ts'))).resolves.toBe(
      join(root, 'server1', 'a.ts'),
    );
  });

  it('置き場の外、`..` で抜けるもの、相対パスはinvalid_path', async () => {
    expect(await code(resolveExistingFileInside(root, join(outside, 'secret.ts')))).toBe(
      'invalid_path',
    );
    expect(
      await code(resolveExistingFileInside(root, join(root, '..', 'outside', 'secret.ts'))),
    ).toBe('invalid_path');
    expect(await code(resolveExistingFileInside(root, 'server1/a.ts'))).toBe('invalid_path');
    expect(await code(resolveExistingFileInside(root, root))).toBe('invalid_path');
  });

  it('置き場の下から外へのシンボリックリンクはinvalid_path', async () => {
    await symlink(outside, join(root, 'link'));
    expect(await code(resolveExistingFileInside(root, join(root, 'link', 'secret.ts')))).toBe(
      'invalid_path',
    );
  });

  it('ないファイルとディレクトリはfile_not_found', async () => {
    expect(await code(resolveExistingFileInside(root, join(root, 'server1', 'b.ts')))).toBe(
      'file_not_found',
    );
    expect(await code(resolveExistingFileInside(root, join(root, 'server1')))).toBe(
      'file_not_found',
    );
  });
});

describe('removeFileInside', () => {
  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false,
    );

  it('置き場の下の通常ファイルを消す。もう一度呼ぶとmissing（成功扱い）', async () => {
    const file = join(root, 'server1', 'a.ts');
    expect(await removeFileInside([root], file)).toBe('removed');
    expect(await exists(file)).toBe(false);
    expect(await removeFileInside([root], file)).toBe('missing');
  });

  it('置き場の外のファイルは消さず、invalid_path', async () => {
    const secret = join(outside, 'secret.ts');
    expect(await code(removeFileInside([root], secret))).toBe('invalid_path');
    expect(await code(removeFileInside([root], join(root, '..', 'outside', 'secret.ts')))).toBe(
      'invalid_path',
    );
    expect(await code(removeFileInside([root], 'server1/a.ts'))).toBe('invalid_path');
    expect(await exists(secret)).toBe(true);
  });

  it('複数の置き場のすべての下になければ消さない（保存先と置き場のルートの両方）', async () => {
    const other = join(base, 'other');
    await mkdir(other);
    const file = join(root, 'server1', 'a.ts');
    expect(await code(removeFileInside([root, other], file))).toBe('invalid_path');
    expect(await exists(file)).toBe(true);
  });

  it('置き場の下から外へのシンボリックリンク経由は消さない', async () => {
    await symlink(outside, join(root, 'link'));
    expect(await code(removeFileInside([root], join(root, 'link', 'secret.ts')))).toBe(
      'invalid_path',
    );
    expect(await exists(join(outside, 'secret.ts'))).toBe(true);
  });

  it('ファイル自体がシンボリックリンクなら消さない（リンク先も、リンクも残る）', async () => {
    await symlink(join(outside, 'secret.ts'), join(root, 'server1', 'link.ts'));
    expect(await code(removeFileInside([root], join(root, 'server1', 'link.ts')))).toBe(
      'invalid_path',
    );
    expect(await exists(join(outside, 'secret.ts'))).toBe(true);
    expect(await exists(join(root, 'server1', 'link.ts'))).toBe(true);
  });

  it('ディレクトリと置き場そのものは消さない', async () => {
    expect(await code(removeFileInside([root], join(root, 'server1')))).toBe('invalid_path');
    expect(await code(removeFileInside([root], root))).toBe('invalid_path');
    expect(await exists(join(root, 'server1', 'a.ts'))).toBe(true);
  });
});
