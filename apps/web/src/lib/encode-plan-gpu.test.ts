import { describe, expect, it } from 'vitest';
import { gpuEncoders } from './encode-plan';

describe('このマシンで変換に使えるGPU（初期設定の判定）', () => {
  it('検出の結果から、NVIDIA・Intel・AMDのエンコーダーを「自動」の順で返す。ソフトウェアは含めない', () => {
    expect(gpuEncoders({ flavor: 'intel', availableEncoders: ['software', 'qsv'] })).toEqual([
      'qsv',
    ]);
    expect(gpuEncoders({ flavor: 'amd', availableEncoders: ['amf', 'software'] })).toEqual(['amf']);
    expect(gpuEncoders({ flavor: 'nvidia', availableEncoders: ['software', 'nvenc'] })).toEqual([
      'nvenc',
    ]);
  });

  it('イメージがGPU用でも、GPUを検出できなければ空（ソフトウェアのみ）', () => {
    expect(gpuEncoders({ flavor: 'intel', availableEncoders: ['software'] })).toEqual([]);
    expect(gpuEncoders({ flavor: 'cpu', availableEncoders: ['software'] })).toEqual([]);
  });

  it('検出の結果がない古い行は、イメージの種類から決める', () => {
    expect(gpuEncoders({ flavor: 'nvidia', availableEncoders: null })).toEqual(['nvenc']);
    expect(gpuEncoders({ flavor: 'intel', availableEncoders: null })).toEqual(['qsv']);
    expect(gpuEncoders({ flavor: 'amd', availableEncoders: null })).toEqual(['amf']);
    expect(gpuEncoders({ flavor: 'cpu', availableEncoders: null })).toEqual([]);
  });
});
