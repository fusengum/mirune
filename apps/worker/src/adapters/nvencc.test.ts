import { describe, expect, it } from 'vitest';
import { createNvencEncoder, decoderFor, nvenccArgs } from './encoders/nvencc';
import { batchInvocation, twoStageInvocations } from './tsreplace';
import type { ProfileSnapshot } from '@mirune/shared/queue';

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
  io = ['-', '-'],
) =>
  nvenccArgs({ profile: p, quality, input: io[0] ?? '-', output: io[1] ?? '-', decoder: 'auto' });

describe('nvenccArgs', () => {
  it('標準：bwdif、qvbr 36、forcecfr、GOP 90、Bフレームなし、HEVC、mpegts', () => {
    expect(args(profile())).toEqual([
      '-i',
      '-',
      '--input-format',
      'mpegts',
      '--tff',
      '--vpp-bwdif',
      'mode=bob,order=tff',
      '--avsync',
      'forcecfr',
      '-c',
      'hevc',
      '--qvbr',
      '36',
      '--gop-len',
      '90',
      '--bframes',
      '0',
      '--output-format',
      'mpegts',
      '-o',
      '-',
    ]);
  });

  it('品質の段階でqvbrが変わる', () => {
    expect(args(profile(), 'high')).toContain('32');
    expect(args(profile(), 'long')).toContain('40');
  });

  it('bobはNVDECのインターレース解除で、avhw（既定）を使う', () => {
    const a = args(profile({ deinterlace: 'bob' }));
    expect(a).toContain('--vpp-deinterlace');
    expect(a).not.toContain('--avsw');
    expect(a).not.toContain('--vpp-bwdif');
  });

  it('noneならインターレース解除も --tffも付けない', () => {
    const a = args(profile({ deinterlace: 'none' }));
    expect(a).not.toContain('--tff');
    expect(a).not.toContain('--vpp-bwdif');
    expect(a).not.toContain('--vpp-deinterlace');
  });

  it('forcecfrと出力形式はプロファイルの追加引数があっても外れない', () => {
    const a = args(profile({ extraArgs: ['--lookahead', '16'] }));
    expect(a).toContain('forcecfr');
    expect(a.slice(-4)).toEqual(['--output-format', 'mpegts', '-o', '-']);
    expect(a.join(' ')).toContain('--lookahead 16 --output-format');
  });

  it('解像度の指定', () => {
    const p = profile({
      qualityParams: {
        high: { qvbr: 32 },
        standard: { qvbr: 36, scale: { width: 1920, height: 1080 } },
        long: { qvbr: 40 },
      },
    });
    expect(args(p).join(' ')).toContain('--output-res 1920x1080');
  });

  it('デコーダーの既定（auto）は、インターレース解除に関わらずavhw', () => {
    expect(decoderFor('auto')).toBe('avhw');
    expect(decoderFor('avhw')).toBe('avhw');
    expect(decoderFor('avsw')).toBe('avsw');
    for (const deinterlace of ['bwdif', 'bob', 'none'] as const) {
      expect(args(profile({ deinterlace }))).not.toContain('--avsw');
    }
  });
});

describe('入力のフレームレート', () => {
  // 頭に抜けのある録画（受信を始め直した直後など）では、NVEncCが頭の数秒のフレーム数から入力を23.976fpsなどと見誤り、
  // --avsync forcecfrでその2倍（47.952fps）に間引いて変換していた
  const withFps = (inputFrameRate: string | null) =>
    nvenccArgs({
      profile: profile(),
      quality: 'standard',
      input: '-',
      output: '-',
      decoder: 'auto',
      inputFrameRate,
    });

  it('元の映像のフレームレートが分かれば --fpsで渡す', () => {
    const a = withFps('30000/1001');
    expect(a.slice(0, 6)).toEqual(['-i', '-', '--input-format', 'mpegts', '--fps', '30000/1001']);
  });

  it('分からなければ付けない（NVEncCの見積もりに任せる）', () => {
    expect(withFps(null)).not.toContain('--fps');
    expect(args(profile())).not.toContain('--fps');
  });

  it('分数の形でない値は渡さない', () => {
    expect(withFps('29.97')).not.toContain('--fps');
    expect(withFps('0/1001')).not.toContain('--fps');
  });
});

describe('avswとbwdifの組み合わせ（avhwが読み取りで止まったあとの読み方）', () => {
  it('--avswだけを足し、--tff・bwdif・forcecfrはそのまま', () => {
    const base = args(profile());
    const sw = nvenccArgs({
      profile: profile(),
      quality: 'standard',
      input: '-',
      output: '-',
      decoder: 'avsw',
    });
    expect(sw.filter((a) => !base.includes(a))).toEqual(['--avsw']);
    expect(sw.filter((a) => a !== '--avsw')).toEqual(base);
    expect(sw).toEqual(expect.arrayContaining(['--tff', '--vpp-bwdif', 'mode=bob,order=tff']));
    expect(sw).toContain('forcecfr');
  });
});

describe('tsreplaceの呼び出し', () => {
  const encoder = createNvencEncoder('/usr/bin/nvencc');
  const context = { profile: profile(), quality: 'standard' as const, decoder: 'auto' as const };

  it('一括：-eの後ろが丸ごとエンコーダーで、入出力は標準入出力', () => {
    const inv = batchInvocation('/usr/bin/tsreplace', encoder, context, '/w/src.ts', '/w/out.ts');
    expect(inv.command).toBe('/usr/bin/tsreplace');
    expect(inv.args.slice(0, 7)).toEqual([
      '-i',
      '/w/src.ts',
      '-o',
      '/w/out.ts',
      '-e',
      '/usr/bin/nvencc',
      '-i',
    ]);
    expect(inv.args[7]).toBe('-');
    expect(inv.args.slice(-2)).toEqual(['-o', '-']);
    expect(inv.args).toContain('forcecfr');
  });

  it('2段階：エンコーダーが映像だけのファイルを作り、-rで置き換える', () => {
    const inv = twoStageInvocations(
      '/usr/bin/tsreplace',
      encoder,
      context,
      '/w/src.ts',
      '/w/video.ts',
      '/w/out.ts',
    );
    expect(inv.encode.command).toBe('/usr/bin/nvencc');
    expect(inv.encode.args.slice(0, 2)).toEqual(['-i', '/w/src.ts']);
    expect(inv.encode.args.slice(-2)).toEqual(['-o', '/w/video.ts']);
    expect(inv.replace).toEqual({
      command: '/usr/bin/tsreplace',
      args: ['-i', '/w/src.ts', '-r', '/w/video.ts', '-o', '/w/out.ts'],
    });
  });
});
