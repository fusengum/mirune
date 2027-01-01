import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { probeEncoder, usableEncoders } from './probe';
import { createQsvEncoder } from './qsvencc';

const tools = {
  tsreplace: '/t',
  ffmpeg: '/f',
  nvencc: '/n',
  qsvencc: '/q',
  vceencc: '/v',
  renderNode: '/dev/dri/renderD128',
};

describe('usableEncoders', () => {
  const gpuOk = () => Promise.resolve({ state: 'ok' as const });

  it('試しの変換が通らないものを除く。ソフトウェアは試さない', async () => {
    const probe = vi.fn((encoder: { id: string }) => Promise.resolve(encoder.id === 'amf'));
    expect(await usableEncoders(tools, probe, gpuOk)).toEqual(['amf', 'software']);
    expect(probe.mock.calls.map(([encoder]) => encoder.id)).toEqual(['nvenc', 'qsv', 'amf']);
  });

  it('NVENCの試しが通らなくても、GPUを見失っているだけなら残す（立て直しに任せる）', async () => {
    const probe = vi.fn(() => Promise.resolve(false));
    const lost = () => Promise.resolve({ state: 'lost' as const, detail: 'Unknown Error' });
    expect(await usableEncoders({ ...tools, renderNode: null }, probe, lost)).toEqual([
      'nvenc',
      'software',
    ]);
  });

  it('道具のないものは試さない', async () => {
    const probe = vi.fn(() => Promise.resolve(true));
    expect(
      await usableEncoders({ ...tools, nvencc: null, renderNode: null }, probe, gpuOk),
    ).toEqual(['software']);
    expect(probe).not.toHaveBeenCalled();
  });
});

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasFfmpeg)('probeEncoder', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirune-probe-test-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const fake = async (body: string) => {
    const path = join(dir, 'qsvencc');
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    await chmod(path, 0o755);
    return createQsvEncoder(path);
  };

  it('本番と同じ引数で、TSの映像を渡して試す', async () => {
    // -iの次が入力、-oの次が出力。入力がTSの形（先頭が0x47）なら写す
    const encoder = await fake(
      'out=""; in=""; while [ $# -gt 0 ]; do case "$1" in -i) in=$2; shift;; -o) out=$2; shift;; esac; shift; done; [ "$(head -c 1 "$in")" = G ] && cp "$in" "$out"',
    );
    expect(await probeEncoder(encoder, 'ffmpeg')).toBe(true);
  }, 30_000);

  it('失敗する、何も出さないときは使えない', async () => {
    expect(await probeEncoder(await fake('exit 1'), 'ffmpeg')).toBe(false);
    expect(await probeEncoder(await fake('exit 0'), 'ffmpeg')).toBe(false);
    expect(await probeEncoder(createQsvEncoder(join(dir, 'missing')), 'ffmpeg')).toBe(false);
  }, 60_000);
});
