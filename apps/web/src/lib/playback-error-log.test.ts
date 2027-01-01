import { describe, expect, it } from 'vitest';
import { playbackErrorLogLine, playbackErrorReportSchema } from './playback-error-log';

const report = {
  mediaId: 306,
  source: 'hls.js',
  type: 'mediaError',
  details: 'bufferAddCodecError',
  message:
    "Failed to execute 'addSourceBuffer' on 'MediaSource': The type provided ('video/mp4;codecs=mp4a.40.4,avc1.64002A') is unsupported.",
  positionSec: 5275.2326,
  action: 'nudge',
} as const;

describe('playbackErrorLogLine', () => {
  it('level 40の1行のJSONにする。種類・文言・位置・画面がしたことを残す', () => {
    const line = playbackErrorLogLine(report, new Date(1_794_403_000_000));
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({
      level: 40,
      time: 1_794_403_000_000,
      msg: 'プレーヤーが再生のエラーを知らせた',
      mediaId: 306,
      source: 'hls.js',
      type: 'mediaError',
      details: 'bufferAddCodecError',
      message: report.message,
      positionSec: 5275.2,
      action: 'nudge',
    });
  });

  it('文言のURLはホスト名を落とし、種類の名前は英数字だけにする', () => {
    const parsed = JSON.parse(
      playbackErrorLogLine({
        ...report,
        type: 'media Error\n{"level":60}',
        message: 'load failed: https://example.test/api/playback/hls/x/seg_00001.m4s',
      }),
    ) as { type: string; message: string };
    expect(parsed.type).toBe('mediaErrorlevel60');
    expect(parsed.message).toBe('load failed: /api/playback/hls/x/seg_00001.m4s');
  });
});

describe('playbackErrorReportSchema', () => {
  it('決めた形だけを受ける', () => {
    expect(playbackErrorReportSchema.safeParse(report).success).toBe(true);
    expect(playbackErrorReportSchema.safeParse({ ...report, action: 'retry' }).success).toBe(false);
    expect(playbackErrorReportSchema.safeParse({ ...report, mediaId: 0 }).success).toBe(false);
    expect(
      playbackErrorReportSchema.safeParse({ ...report, details: 'x'.repeat(65) }).success,
    ).toBe(false);
    expect(playbackErrorReportSchema.safeParse(null).success).toBe(false);
  });
});
