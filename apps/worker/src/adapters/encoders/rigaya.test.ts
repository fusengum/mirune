import { describe, expect, it } from 'vitest';
import type { ProfileSnapshot } from '@mirune/shared/queue';
import { parseEncoderProgress } from './progress';
import { createQsvEncoder, qsvIcq, qsvenccArgs } from './qsvencc';
import { createVceEncoder, vceQp, vceenccArgs } from './vceencc';
import type { EncodeArgsContext } from './types';

const profile = (over: Partial<ProfileSnapshot> = {}): ProfileSnapshot => ({
  id: 1,
  name: 'その他',
  fpsMode: 'cfr60',
  deinterlace: 'bwdif',
  qualityParams: { high: { qvbr: 32 }, standard: { qvbr: 36 }, long: { qvbr: 40 } },
  extraArgs: ['--nvenc-only-arg'],
  ...over,
});

const context = (over: Partial<EncodeArgsContext> = {}): EncodeArgsContext => ({
  profile: profile(),
  quality: 'standard',
  input: '-',
  output: '-',
  decoder: 'auto',
  inputFrameRate: '30000/1001',
  ...over,
});

describe('qsvenccArgs', () => {
  it('標準：--backend qsv、GPUのbob、ICQ 26、forcecfr、GOP 90、Bフレームなし、HEVC、mpegts', () => {
    expect(qsvenccArgs(context())).toEqual([
      '-i',
      '-',
      '--input-format',
      'mpegts',
      '--backend',
      'qsv',
      '--tff',
      '--vpp-deinterlace',
      'bob',
      '--avsync',
      'forcecfr',
      '-c',
      'hevc',
      '--icq',
      '26',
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

  it('画質の段階でICQが変わる。値は1〜51に収める', () => {
    expect(qsvenccArgs(context({ quality: 'high' }))).toContain('22');
    expect(qsvenccArgs(context({ quality: 'long' }))).toContain('30');
    expect(qsvIcq(100)).toBe(51);
    expect(qsvIcq(0)).toBe(1);
  });

  it('avswのときだけ--avswを付ける。NVEncCの生の引数と--fpsは渡さない', () => {
    const avhw = qsvenccArgs(context());
    expect(avhw).not.toContain('--avsw');
    const avsw = qsvenccArgs(context({ decoder: 'avsw' }));
    expect(avsw).toContain('--avsw');
    expect(avsw).not.toContain('--nvenc-only-arg');
    expect(avsw).not.toContain('--fps');
  });

  it('解除しないときはフィールドの指定も解除も付けない。縮小は--output-res', () => {
    const a = qsvenccArgs(
      context({
        profile: profile({
          deinterlace: 'none',
          qualityParams: {
            high: { qvbr: 32 },
            standard: { qvbr: 36, scale: { width: 1280, height: 720 } },
            long: { qvbr: 40 },
          },
        }),
      }),
    );
    expect(a).not.toContain('--tff');
    expect(a.join(' ')).toContain('--output-res 1280x720');
  });

  it('エンコーダーの印はqsv', () => {
    expect(createQsvEncoder('/usr/bin/qsvencc')).toMatchObject({
      id: 'qsv',
      command: '/usr/bin/qsvencc',
    });
  });
});

describe('vceenccArgs', () => {
  it('標準：--backend vaapi（必須）、--avhw、OpenCLのbwdif、CQP、forcecfr、HEVC、mpegts', () => {
    expect(vceenccArgs(context())).toEqual([
      '-i',
      '-',
      '--input-format',
      'mpegts',
      '--backend',
      'vaapi',
      '--avhw',
      '--interlace',
      'tff',
      '--vpp-bwdif',
      'mode=bob,order=tff',
      '--avsync',
      'forcecfr',
      '-c',
      'hevc',
      '--cqp',
      '28:30:32',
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

  it('--backend vaapiは、どの引数でも必ず付く', () => {
    for (const deinterlace of ['bwdif', 'bob', 'none'] as const) {
      for (const decoder of ['auto', 'avhw', 'avsw'] as const) {
        const a = vceenccArgs(context({ profile: profile({ deinterlace }), decoder }));
        expect(a.join(' ')).toContain('--backend vaapi');
      }
    }
  });

  it('bobはyadif。avswのときは--avhwの代わりに--avsw', () => {
    const bob = vceenccArgs(context({ profile: profile({ deinterlace: 'bob' }) }));
    expect(bob.join(' ')).toContain('--vpp-yadif mode=bob_tff');
    expect(bob).not.toContain('--vpp-bwdif');
    const avsw = vceenccArgs(context({ decoder: 'avsw' }));
    expect(avsw).toContain('--avsw');
    expect(avsw).not.toContain('--avhw');
    expect(avsw).not.toContain('--nvenc-only-arg');
  });

  it('画質の段階でQPが変わる。値は0〜51に収める', () => {
    expect(vceenccArgs(context({ quality: 'high' })).join(' ')).toContain('--cqp 24:26:28');
    expect(vceenccArgs(context({ quality: 'long' })).join(' ')).toContain('--cqp 32:34:36');
    expect(vceQp(100)).toBe(51);
    expect(vceQp(0)).toBe(0);
  });

  it('エンコーダーの印はamf', () => {
    expect(createVceEncoder('/usr/bin/vceencc')).toMatchObject({ id: 'amf' });
  });
});

describe('進み具合の行', () => {
  it('QSVEncC・VCEEncCの行（NVEncCと同じ形）を読める', () => {
    expect(
      parseEncoderProgress('[12.3%] 5000 frames: 180.50 fps, 3000 kbps, remain 0:01:23, GPU 20%'),
    ).toEqual({ percent: 12.3, frames: 5000, fps: 180.5, remainSec: 83 });
    expect(parseEncoderProgress('5000 frames: 120.00 fps, 3000 kbps, GPU 30%')).toMatchObject({
      percent: null,
      frames: 5000,
      fps: 120,
    });
  });
});
