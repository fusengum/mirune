import { describe, expect, it } from 'vitest';
import {
  INIT_FILE,
  MASTER_PLAYLIST_FILE,
  PLAYLIST_FILE,
  isHlsFileName,
  segmentFile,
  sessionIdSchema,
  startSessionRequestSchema,
} from './index';

describe('isHlsFileName', () => {
  it('プレイリスト、初期化、断片の名前だけ通す', () => {
    expect(isHlsFileName(PLAYLIST_FILE)).toBe(true);
    expect(isHlsFileName(MASTER_PLAYLIST_FILE)).toBe(true);
    expect(isHlsFileName(INIT_FILE)).toBe(true);
    expect(isHlsFileName(segmentFile(0))).toBe(true);
    expect(isHlsFileName(segmentFile(123))).toBe(true);
  });

  it.each([
    '../index.m3u8',
    'a/index.m3u8',
    '..',
    '',
    'index.m3u8.tmp',
    'master.m3u8.tmp',
    'seg_1.m4s',
    'seg_000001.m4s',
    'seg_00001.m4s.tmp',
    'index.m3u8\n',
    'INDEX.M3U8',
  ])('%jは通さない', (name) => {
    expect(isHlsFileName(name)).toBe(false);
  });
});

describe('sessionIdSchema', () => {
  it('UUIDだけ通す', () => {
    expect(sessionIdSchema.safeParse('3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a11').success).toBe(true);
    expect(sessionIdSchema.safeParse('../etc').success).toBe(false);
    expect(sessionIdSchema.safeParse('').success).toBe(false);
  });
});

describe('startSessionRequestSchema', () => {
  const converted = {
    source: 'converted',
    mediaId: 1,
    path: '/srv/a.ts',
    resolution: '1080p',
    sourceHeight: 1080,
    startSec: 0,
    codecs: ['hevc', 'h264'],
  };
  const broadcast = {
    source: 'broadcast',
    mediaId: 2,
    recorder: 'ch_3273801040',
    recordId: 1_794_042_000,
    resolution: '720p',
    sourceHeight: 1080,
    startSec: 125.5,
    codecs: ['h264'],
  };

  it('変換済みの番組：絶対パスだけ通す', () => {
    expect(startSessionRequestSchema.safeParse(converted).success).toBe(true);
    expect(startSessionRequestSchema.safeParse({ ...converted, path: 'a.ts' }).success).toBe(false);
    expect(startSessionRequestSchema.safeParse({ ...converted, mediaId: 0 }).success).toBe(false);
  });

  it('放送画質：記録のrecorder名と番号、リングのファイルは任意（絶対パスのみ）', () => {
    expect(startSessionRequestSchema.safeParse(broadcast).success).toBe(true);
    const ring = { tsFile: '/srv/mirune/ring/a/1.ts', dataFile: '/srv/mirune/ring/a/1.json' };
    expect(startSessionRequestSchema.safeParse({ ...broadcast, ring }).success).toBe(true);
    expect(
      startSessionRequestSchema.safeParse({ ...broadcast, ring: { ...ring, tsFile: '1.ts' } })
        .success,
    ).toBe(false);
    // recorder名にパスの区切りは入れられない
    expect(startSessionRequestSchema.safeParse({ ...broadcast, recorder: '../x' }).success).toBe(
      false,
    );
  });

  it('残した番組のコピー：growing（伸びているファイル）は省略でき、真偽のみ通す', () => {
    const copy = { ...converted, source: 'broadcast_copy', durationSec: 60 };
    expect(startSessionRequestSchema.safeParse(copy).success).toBe(true);
    expect(startSessionRequestSchema.safeParse({ ...copy, growing: true }).success).toBe(true);
    expect(startSessionRequestSchema.safeParse({ ...copy, growing: 'yes' }).success).toBe(false);
  });

  it('解像度は定義にあるもの。位置は0以上、元の高さは範囲内', () => {
    expect(startSessionRequestSchema.safeParse({ ...converted, resolution: '720p' }).success).toBe(
      true,
    );
    expect(startSessionRequestSchema.safeParse({ ...converted, resolution: '999p' }).success).toBe(
      false,
    );
    expect(startSessionRequestSchema.safeParse({ ...converted, startSec: -1 }).success).toBe(false);
    expect(startSessionRequestSchema.safeParse({ ...converted, sourceHeight: 10 }).success).toBe(
      false,
    );
    expect(startSessionRequestSchema.safeParse({ ...converted, source: 'other' }).success).toBe(
      false,
    );
  });

  it('端末が再生できるコーデックを1〜2個、H.264かHEVCで載せる', () => {
    expect(startSessionRequestSchema.safeParse({ ...converted, codecs: [] }).success).toBe(false);
    expect(startSessionRequestSchema.safeParse({ ...converted, codecs: ['vp9'] }).success).toBe(
      false,
    );
    expect(startSessionRequestSchema.safeParse({ ...converted, codecs: undefined }).success).toBe(
      false,
    );
  });

  it('replacesはUUIDだけ', () => {
    const id = '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a11';
    expect(startSessionRequestSchema.safeParse({ ...converted, replaces: id }).success).toBe(true);
    expect(startSessionRequestSchema.safeParse({ ...converted, replaces: '../x' }).success).toBe(
      false,
    );
  });
});
