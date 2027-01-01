import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { windowsHostNeedsUpdate } from './windows-host';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mirune-windows-host-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function files(installed: string | null, current: string | null) {
  const paths = { installed: join(dir, 'installed'), current: join(dir, 'current') };
  rmSync(paths.installed, { force: true });
  rmSync(paths.current, { force: true });
  if (installed !== null) writeFileSync(paths.installed, installed);
  if (current !== null) writeFileSync(paths.current, current);
  return paths;
}

describe('windowsHostNeedsUpdate', () => {
  it('指紋が違えば必要', async () => {
    const f = files('hash=aaa\nversion=0.11.0\n', 'bbb\n');
    expect(await windowsHostNeedsUpdate(f, '0.12.0')).toBe(true);
  });
  it('同じなら不要', async () => {
    const f = files('hash=bbb\nversion=0.11.0\n', 'bbb\n');
    expect(await windowsHostNeedsUpdate(f, '0.12.0')).toBe(false);
  });
  it('Windows版ではないマシン（ファイルがない）では表示しない', async () => {
    expect(await windowsHostNeedsUpdate(files(null, 'bbb\n'), '0.12.0')).toBe(false);
    expect(await windowsHostNeedsUpdate(files('hash=aaa\n', null), '0.12.0')).toBe(false);
  });
  it('Windows側が本体より新しければ不要', async () => {
    const f = files('hash=aaa\nversion=0.13.0\n', 'bbb\n');
    expect(await windowsHostNeedsUpdate(f, '0.12.0')).toBe(false);
  });
});
