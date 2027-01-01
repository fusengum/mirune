import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pickVersionLine, resolveCmToolchain, resolveJlDir } from '../toolchain';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mirune-cm-tools-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function tool(path: string): Promise<void> {
  await writeFile(path, '#!/bin/sh\nexit 0\n');
  await chmod(path, 0o755);
}

async function layout(): Promise<{ bin: string; jl: string }> {
  const bin = join(dir, 'bin');
  const jl = join(dir, 'share', 'join_logo_scp', 'JL');
  await mkdir(bin, { recursive: true });
  await mkdir(jl, { recursive: true });
  for (const name of ['dtvindex', 'chapter_exe', 'logoframe', 'join_logo_scp']) {
    await tool(join(bin, name));
  }
  await writeFile(join(jl, 'JL_標準.txt'), '');
  return { bin, jl };
}

describe('CMの道具の場所', () => {
  it('PATHから4つを探し、JLのディレクトリはjoin_logo_scpの隣のshareから決める', async () => {
    const { bin, jl } = await layout();
    const { toolchain, missing } = resolveCmToolchain({ PATH: bin });
    expect(missing).toEqual([]);
    expect(toolchain).toEqual({
      dtvindex: join(bin, 'dtvindex'),
      chapterExe: join(bin, 'chapter_exe'),
      logoframe: join(bin, 'logoframe'),
      joinLogoScp: join(bin, 'join_logo_scp'),
      jlDir: join(bin, '..', 'share', 'join_logo_scp', 'JL'),
    });
    expect(resolveJlDir(join(bin, 'join_logo_scp'), { MIRUNE_JL_DIR: jl })).toBe(jl);
  });

  it('環境変数の指定がPATHより先。指定の先がなければ見つからないとする', async () => {
    const { bin } = await layout();
    const other = join(dir, 'other-logoframe');
    await tool(other);
    expect(
      resolveCmToolchain({ PATH: bin, MIRUNE_BIN_LOGOFRAME: other }).toolchain?.logoframe,
    ).toBe(other);
    expect(
      resolveCmToolchain({ PATH: bin, MIRUNE_BIN_LOGOFRAME: join(dir, 'none') }).missing,
    ).toEqual(['logoframe']);
  });

  it('JLのスクリプトがなければ揃っていないとする', async () => {
    const { bin } = await layout();
    expect(resolveCmToolchain({ PATH: bin, MIRUNE_JL_DIR: join(dir, 'empty') }).missing).toEqual([
      'jl',
    ]);
  });

  it('道具が足りなければ足りない名前を返す', () => {
    expect(resolveCmToolchain({ PATH: dir }).missing).toEqual([
      'dtvindex',
      'chapter_exe',
      'logoframe',
      'join_logo_scp',
      'jl',
    ]);
  });

  it('出力からバージョンの行を拾う', () => {
    expect(pickVersionLine('dtvindex 0.2\nUsage:\n', /^dtvindex \S+/)).toBe('dtvindex 0.2');
    expect(pickVersionLine('\nlogoframe 1.21\n  Input : AviSynth=disabled', /^logoframe \S+/)).toBe(
      'logoframe 1.21',
    );
    expect(pickVersionLine('nothing', /^join_logo_scp ver\S+/)).toBeNull();
  });
});
