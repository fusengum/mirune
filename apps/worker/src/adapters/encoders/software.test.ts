import { describe, expect, it } from 'vitest';
import type { ProfileSnapshot } from '@mirune/shared/queue';
import { batchInvocation, twoStageInvocations } from '../tsreplace';
import { SOFTWARE_CRF_OFFSET, createSoftwareEncoder, softwareArgs, softwareCrf } from './software';

const profile = (over: Partial<ProfileSnapshot> = {}): ProfileSnapshot => ({
  id: 1,
  name: 'その他',
  fpsMode: 'cfr60',
  deinterlace: 'bwdif',
  qualityParams: { high: { qvbr: 32 }, standard: { qvbr: 36 }, long: { qvbr: 40 } },
  extraArgs: [],
  ...over,
});

const args = (
  p: ProfileSnapshot,
  quality: 'high' | 'standard' | 'long' = 'standard',
  io: [string, string] = ['-', '-'],
) => softwareArgs({ profile: p, quality, input: io[0], output: io[1], decoder: 'auto' });

describe('softwareArgs', () => {
  it('標準：bwdif（フィールドごと、上が先）、libx265、GOP 90、Bフレームなし、映像のみ、mpegts', () => {
    expect(args(profile())).toEqual([
      '-hide_banner',
      '-y',
      '-f',
      'mpegts',
      '-i',
      '-',
      '-copyts',
      '-start_at_zero',
      '-map',
      '0:v:0',
      '-vf',
      'bwdif=mode=send_field:parity=tff:deint=all',
      '-an',
      '-c:v',
      'libx265',
      '-preset',
      'veryfast',
      '-crf',
      String(36 + SOFTWARE_CRF_OFFSET),
      '-g',
      '90',
      '-bf',
      '0',
      '-x265-params',
      'log-level=error',
      '-f',
      'mpegts',
      '-',
    ]);
  });

  it('画質の3段階は、qvbrにエンコーダーごとの差分を足したcrfになる', () => {
    const crf = (q: 'high' | 'standard' | 'long') => {
      const list = args(profile(), q);
      return Number(list[list.indexOf('-crf') + 1]);
    };
    expect(crf('high')).toBeLessThan(crf('standard'));
    expect(crf('standard')).toBeLessThan(crf('long'));
    expect(softwareCrf(36)).toBe(28);
    expect(softwareCrf(200)).toBe(51);
    expect(softwareCrf(0)).toBe(0);
  });

  it('bobはyadif、noneはフィルターなし、解像度の指定があればscaleを足す', () => {
    expect(args(profile({ deinterlace: 'bob' }))).toContain(
      'yadif=mode=send_field:parity=tff:deint=all',
    );
    expect(args(profile({ deinterlace: 'none' }))).not.toContain('-vf');
    const scaled = args(
      profile({
        qualityParams: {
          high: { qvbr: 32 },
          standard: { qvbr: 36, scale: { width: 1280, height: 720 } },
          long: { qvbr: 40 },
        },
      }),
    );
    expect(scaled).toContain('bwdif=mode=send_field:parity=tff:deint=all,scale=1280:720');
  });

  it('追加の指定（NVEncCの生の引数）は渡さない', () => {
    expect(args(profile({ extraArgs: ['--vpp-nlmeans'] }))).not.toContain('--vpp-nlmeans');
  });

  it('入力がファイルのとき（2段階）だけ、標準入力を読まない指定を付ける', () => {
    expect(args(profile(), 'standard', ['/w/src.ts', '/w/video.ts'])).toContain('-nostdin');
    expect(args(profile())).not.toContain('-nostdin');
  });
});

describe('tsreplaceの呼び出し（ソフトウェア）', () => {
  const encoder = createSoftwareEncoder('/usr/bin/ffmpeg');
  const context = { profile: profile(), quality: 'standard' as const, decoder: 'auto' as const };

  it('一括：-eのあとがffmpegで、入出力は標準入出力', () => {
    const inv = batchInvocation('/usr/bin/tsreplace', encoder, context, '/w/src.ts', '/w/out.ts');
    expect(inv.args.slice(0, 6)).toEqual([
      '-i',
      '/w/src.ts',
      '-o',
      '/w/out.ts',
      '-e',
      '/usr/bin/ffmpeg',
    ]);
    expect(inv.args.slice(-3)).toEqual(['-f', 'mpegts', '-']);
  });

  it('2段階：ffmpegが映像だけのファイルを作り、-rで置き換える', () => {
    const inv = twoStageInvocations(
      '/usr/bin/tsreplace',
      encoder,
      context,
      '/w/src.ts',
      '/w/video.ts',
      '/w/out.ts',
    );
    expect(inv.encode.command).toBe('/usr/bin/ffmpeg');
    expect(inv.encode.args).toContain('/w/src.ts');
    expect(inv.encode.args.at(-1)).toBe('/w/video.ts');
    expect(inv.replace.args).toEqual(['-i', '/w/src.ts', '-r', '/w/video.ts', '-o', '/w/out.ts']);
  });
});
