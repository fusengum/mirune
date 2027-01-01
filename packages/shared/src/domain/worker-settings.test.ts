import { describe, expect, it } from 'vitest';
import {
  AUTO_ENCODER_ORDER,
  isReadyBackend,
  isReadyStreamBackend,
  parseCapableEncoders,
  parseWorkerSettings,
  serializeWorkerSettings,
} from './worker-settings';

describe('worker-settings（encoderに渡すRedisの形）', () => {
  it('書いた形をそのまま読める。常時は空文字でnullに戻る', () => {
    const settings = {
      encodeBackend: 'nvenc' as const,
      streamBackend: 'software' as const,
      concurrency: 2,
      windowStart: null,
      windowEnd: null,
    };
    const raw = serializeWorkerSettings(settings);
    expect(raw).toEqual({
      encodeBackend: 'nvenc',
      streamBackend: 'software',
      concurrency: '2',
      windowStart: '',
      windowEnd: '',
    });
    expect(parseWorkerSettings(raw)).toEqual(settings);
    expect(
      parseWorkerSettings(serializeWorkerSettings({ ...settings, windowStart: 22, windowEnd: 6 })),
    ).toEqual({ ...settings, windowStart: 22, windowEnd: 6 });
  });

  it('古い形（streamBackendがないhash）は再生用のエンコーダーを自動として読む', () => {
    expect(
      parseWorkerSettings({
        encodeBackend: 'nvenc',
        concurrency: '2',
        windowStart: '',
        windowEnd: '',
      }),
    ).toEqual({
      encodeBackend: 'nvenc',
      streamBackend: 'auto',
      concurrency: 2,
      windowStart: null,
      windowEnd: null,
    });
  });

  it('形が違えばnull（encoderは環境変数の値のまま）', () => {
    expect(parseWorkerSettings({})).toBeNull();
    expect(parseWorkerSettings({ encodeBackend: 'nvenc', concurrency: '0' })).toBeNull();
    expect(parseWorkerSettings({ encodeBackend: 'bogus', concurrency: '1' })).toBeNull();
  });

  it('変換で動くのは、自動・NVENC・QSV・AMD・ソフトウェアのすべて', () => {
    for (const value of ['auto', 'nvenc', 'qsv', 'amf', 'software'] as const) {
      expect(isReadyBackend(value)).toBe(true);
    }
  });

  it('ソフトウェアへの切り替えは、書いたときだけhashに入り、読み戻せる', () => {
    const base = {
      encodeBackend: 'auto' as const,
      streamBackend: 'auto' as const,
      concurrency: 1,
      windowStart: null,
      windowEnd: null,
    };
    expect(serializeWorkerSettings(base)).not.toHaveProperty('softwareFallback');
    const on = serializeWorkerSettings({ ...base, softwareFallback: true });
    expect(on.softwareFallback).toBe('1');
    expect(parseWorkerSettings(on)?.softwareFallback).toBe(true);
    const off = serializeWorkerSettings({ ...base, softwareFallback: false });
    expect(parseWorkerSettings(off)?.softwareFallback).toBe(false);
    expect(parseWorkerSettings(serializeWorkerSettings(base))?.softwareFallback).toBeUndefined();
  });

  it('capabilitiesのencodersを読む。ないときはnull、知らない値は捨てる', () => {
    expect(parseCapableEncoders({})).toBeNull();
    expect(parseCapableEncoders(null)).toBeNull();
    expect(parseCapableEncoders({ encoders: ['nvenc', 'software', 'auto', 'x', 3] })).toEqual([
      'nvenc',
      'software',
    ]);
    expect(parseCapableEncoders({ encoders: [] })).toEqual([]);
    expect(AUTO_ENCODER_ORDER).not.toContain('software');
  });

  it('再生用のエンコーダーも、自動・NVENC・QSV・AMD・ソフトウェアのすべてが動く', () => {
    for (const value of ['auto', 'nvenc', 'qsv', 'amf', 'software'] as const) {
      expect(isReadyStreamBackend(value)).toBe(true);
    }
  });
});
