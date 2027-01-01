import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isInsideRoot, isInsideRootReal } from './paths';

describe('isInsideRoot', () => {
  const root = '/srv/mirune/archive';
  it('置き場の下だけtrue', () => {
    expect(isInsideRoot(root, '/srv/mirune/archive/server1/1.ts')).toBe(true);
    expect(isInsideRoot(`${root}/`, '/srv/mirune/archive/server1/1.ts')).toBe(true);
  });
  it.each([
    '/srv/mirune/archive',
    '/srv/mirune/archive/',
    '/srv/mirune/archive/../secret.ts',
    '/srv/mirune/archive-other/1.ts',
    '/etc/passwd',
    'server1/1.ts',
    '',
  ])('%jはfalse', (path) => {
    expect(isInsideRoot(root, path)).toBe(false);
  });
});

describe('isInsideRootReal', () => {
  let base: string;
  beforeAll(async () => {
    base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-paths-')));
    await mkdir(join(base, 'root'));
    await mkdir(join(base, 'outside'));
    await writeFile(join(base, 'root', 'a.jpg'), 'x');
    await writeFile(join(base, 'outside', 'b.jpg'), 'x');
    await symlink(join(base, 'outside'), join(base, 'root', 'link'));
  });
  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('実在して、リンクをたどってもrootの下ならtrue', async () => {
    expect(await isInsideRootReal(join(base, 'root'), join(base, 'root', 'a.jpg'))).toBe(true);
  });
  it('リンクで外に出るもの、存在しないものはfalse', async () => {
    expect(await isInsideRootReal(join(base, 'root'), join(base, 'root', 'link', 'b.jpg'))).toBe(
      false,
    );
    expect(await isInsideRootReal(join(base, 'root'), join(base, 'root', 'none.jpg'))).toBe(false);
  });
});
