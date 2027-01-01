import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { serializeWorkerSettings } from '@mirune/shared/domain';
import {
  detectEncoder,
  detectVaapi,
  readStreamBackend,
  resolveStreamEncoder,
} from './encoder-choice';

describe('detectEncoder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mirune-encoder-choice-'));
  const ffmpeg = join(dir, 'ffmpeg');
  writeFileSync(
    ffmpeg,
    "#!/bin/sh\necho ' V....D h264_nvenc           NVIDIA NVENC H.264 encoder'\n",
  );
  chmodSync(ffmpeg, 0o755);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const only = (node: string) => (path: string) => path === node;

  it('Linuxの /dev/nvidiactl が見えて、ffmpegにh264_nvencがあればNVENC', async () => {
    expect(await detectEncoder(ffmpeg, 'auto', only('/dev/nvidiactl'))).toBe('nvenc');
  });

  it('Windows（WSL2）の /dev/dxg が見えて、ffmpegにh264_nvencがあればNVENC', async () => {
    expect(await detectEncoder(ffmpeg, 'auto', only('/dev/dxg'))).toBe('nvenc');
  });

  it('NVIDIAのGPUがなく、VA-APIの試しの変換が通れば、VA-API', async () => {
    const probe = vi.fn(() => Promise.resolve(true));
    const node = '/dev/dri/renderD128';
    expect(await detectEncoder(join(dir, 'missing'), 'auto', () => false, { node, probe })).toBe(
      'vaapi',
    );
    expect(probe).toHaveBeenCalledWith(join(dir, 'missing'), node);
  });

  it('NVENCがあればVA-APIは試さない', async () => {
    const probe = vi.fn(() => Promise.resolve(true));
    expect(
      await detectEncoder(ffmpeg, 'auto', only('/dev/nvidiactl'), {
        node: '/dev/dri/renderD128',
        probe,
      }),
    ).toBe('nvenc');
    expect(probe).not.toHaveBeenCalled();
  });

  it('NVIDIAのGPUもVA-APIもなければ、ソフトウェア', async () => {
    const none = { node: null, probe: () => Promise.resolve(false) };
    expect(await detectEncoder(join(dir, 'missing'), 'auto', () => false, none)).toBe('software');
  });

  it('VA-APIの試しの変換が通らなければ、ソフトウェア', async () => {
    const failing = { node: '/dev/dri/renderD128', probe: () => Promise.resolve(false) };
    expect(await detectVaapi('ffmpeg', failing)).toBe('software');
  });

  it('環境変数で決めていれば、検出しない', async () => {
    expect(await detectEncoder(join(dir, 'missing'), 'nvenc', () => false)).toBe('nvenc');
    expect(await detectEncoder(join(dir, 'missing'), 'vaapi', () => false)).toBe('vaapi');
  });
});

describe('resolveStreamEncoder', () => {
  it('画面でNVENCかソフトウェアを選んでいれば、環境変数とGPUの検出に関係なくそれを使う', async () => {
    const detect = vi.fn(() => Promise.resolve('nvenc' as const));
    expect(await resolveStreamEncoder('ffmpeg', 'software', 'nvenc', detect)).toBe('software');
    expect(await resolveStreamEncoder('ffmpeg', 'nvenc', 'software', detect)).toBe('nvenc');
    expect(detect).not.toHaveBeenCalled();
  });

  it('自動は、環境変数の値で検出に任せる', async () => {
    const detect = vi.fn((_ffmpeg: string, setting: 'auto' | 'nvenc' | 'vaapi' | 'software') =>
      Promise.resolve(setting === 'auto' ? ('software' as const) : setting),
    );
    expect(await resolveStreamEncoder('ffmpeg', 'auto', 'auto', detect)).toBe('software');
    expect(await resolveStreamEncoder('ffmpeg', 'auto', 'nvenc', detect)).toBe('nvenc');
  });

  it('画面でQSV・AMDを選んでいれば、VA-APIの試しの変換の結果で、VA-APIかソフトウェア', async () => {
    const detect = vi.fn(() => Promise.resolve('nvenc' as const));
    const detectVa = vi.fn(() => Promise.resolve('vaapi' as const));
    expect(await resolveStreamEncoder('ffmpeg', 'qsv', 'nvenc', detect, detectVa)).toBe('vaapi');
    expect(await resolveStreamEncoder('ffmpeg', 'amf', 'auto', detect, detectVa)).toBe('vaapi');
    expect(detect).not.toHaveBeenCalled();
    const failing = vi.fn(() => Promise.resolve('software' as const));
    expect(await resolveStreamEncoder('ffmpeg', 'amf', 'auto', detect, failing)).toBe('software');
  });
});

describe('readStreamBackend', () => {
  const settings = {
    encodeBackend: 'nvenc' as const,
    concurrency: 1,
    windowStart: null,
    windowEnd: null,
  };

  it('hashのstreamBackendを読む', async () => {
    const redis = {
      hgetall: () =>
        Promise.resolve(serializeWorkerSettings({ ...settings, streamBackend: 'software' })),
    };
    expect(await readStreamBackend(redis, 'server1')).toBe('software');
  });

  it('hashがない・古い形（streamBackendがない）なら自動', async () => {
    expect(await readStreamBackend({ hgetall: () => Promise.resolve({}) }, 'server1')).toBe('auto');
    expect(
      await readStreamBackend(
        {
          hgetall: () =>
            Promise.resolve({
              encodeBackend: 'nvenc',
              concurrency: '2',
              windowStart: '',
              windowEnd: '',
            }),
        },
        'server1',
      ),
    ).toBe('auto');
  });
});
