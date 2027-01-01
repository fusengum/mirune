import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probeNvidiaGpu } from './gpu';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mirune-gpu-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** nvidia-smiの代わりのシェルスクリプトを置く */
async function fakeSmi(body: string): Promise<string> {
  const path = join(dir, 'nvidia-smi');
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

describe('probeNvidiaGpu', () => {
  it('GPUの一覧が読めれば見えている', async () => {
    const smi = await fakeSmi(
      'echo "GPU 0: NVIDIA GeForce GTX 1080 (UUID: GPU-00000000-0000-0000-0000-000000000000)"',
    );
    expect(await probeNvidiaGpu(smi)).toEqual({ state: 'ok' });
  });

  it('daemon-reloadのあとのコンテナの中の出力（NVMLの初期化の失敗）は、見失ったとする', async () => {
    const smi = await fakeSmi('echo "Failed to initialize NVML: Unknown Error" >&2; exit 255');
    const result = await probeNvidiaGpu(smi);
    expect(result.state).toBe('lost');
    expect(result.state === 'lost' ? result.detail : '').toContain('Failed to initialize NVML');
  });

  it('標準出力に失敗の理由を出す場合も同じ', async () => {
    const smi = await fakeSmi('echo "Failed to initialize NVML: Unknown Error"; exit 255');
    const result = await probeNvidiaGpu(smi);
    expect(result.state).toBe('lost');
    expect(result.state === 'lost' ? result.detail : '').toContain('NVML');
  });

  it('終了コード0でもGPUの行がなければ見えていない', async () => {
    const smi = await fakeSmi('echo "No devices were found"');
    expect((await probeNvidiaGpu(smi)).state).toBe('lost');
  });

  it('時間内に終わらなければ見失ったとする', async () => {
    const smi = await fakeSmi('sleep 5');
    const result = await probeNvidiaGpu(smi, { timeoutMs: 100 });
    expect(result).toEqual({ state: 'lost', detail: 'nvidia-smiが時間内に終わらなかった' });
  });

  it('nvidia-smiを起こせなければ、GPUの有無は分からない（unavailable）', async () => {
    const result = await probeNvidiaGpu(join(dir, 'missing'));
    expect(result.state).toBe('unavailable');
  });
});
