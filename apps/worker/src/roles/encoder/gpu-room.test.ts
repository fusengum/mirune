import { describe, expect, it } from 'vitest';
import { type GpuState, gpuRoom, readGpuState } from './gpu-room';

const gpu = (freeMb: number, loaded: Partial<GpuState> = {}): GpuState => ({
  freeMb,
  asrMb: 2500,
  ocrMb: 2200,
  asrLoaded: false,
  ocrLoaded: false,
  ...loaded,
});

describe('gpuRoom', () => {
  it('空きが分からなければ、どれも載らないものとみなす', () => {
    expect(gpuRoom(null, 0)).toEqual({ asr: false, ocr: false, both: false });
  });

  it('4 GBのGPU：変換1本と文字起こし・テロップのどちらか1つは載る。両方は載らない', () => {
    // 待機中の空きは約3640。変換が1本動くと約3270
    expect(gpuRoom(gpu(3640), 1)).toEqual({ asr: true, ocr: true, both: false });
    expect(gpuRoom(gpu(3270), 0)).toEqual({ asr: true, ocr: true, both: false });
    // 載せたあとも続けてよい
    expect(gpuRoom(gpu(800, { asrLoaded: true }), 0)).toMatchObject({ asr: true, ocr: false });
  });

  it('4 GBのGPU：同時に2本変換するなら、変換の分を空ける', () => {
    expect(gpuRoom(gpu(3640), 2).asr).toBe(false);
    expect(gpuRoom(gpu(400, { asrLoaded: true }), 0).asr).toBe(false);
  });

  it('8 GBのGPU：変換2本の分を空けても、両方載る', () => {
    expect(gpuRoom(gpu(7700), 2)).toEqual({ asr: true, ocr: true, both: true });
  });
});

describe('readGpuState', () => {
  const health = {
    state: 'ready',
    device: 'cuda',
    model: 'm',
    computeType: 'c',
    loaded: true,
    download: null,
    ocr: { state: 'ready', provider: 'cuda', loaded: false },
  } as const;

  it('asrの答えから読む。空きを答えない・つながらないときはnull', async () => {
    const withGpu = { ...health, gpu: { freeMb: 900, asrMb: 2500, ocrMb: 2200 } };
    expect(await readGpuState({ health: () => Promise.resolve(withGpu) })).toEqual(
      gpu(900, { asrLoaded: true }),
    );
    expect(await readGpuState({ health: () => Promise.resolve(health) })).toBeNull();
    expect(await readGpuState({ health: () => Promise.reject(new Error('x')) })).toBeNull();
    expect(await readGpuState(null)).toBeNull();
  });
});
