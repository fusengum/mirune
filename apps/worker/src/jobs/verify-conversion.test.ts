import { describe, expect, it } from 'vitest';
import type { ProbeResult } from '../adapters/ffmpeg/ffprobe';
import { TsInspector } from '../adapters/tsinspect';
import { buildTs } from '../testing/ts-fixture';
import { verifyConversion } from './verify-conversion';

const inspection = (opts: Parameters<typeof buildTs>[0]) => {
  const i = new TsInspector();
  i.push(buildTs(opts));
  return i.finish();
};
const probe = (over: Partial<ProbeResult> & { codec?: string; fps?: number } = {}): ProbeResult => {
  const video = {
    pid: 0x111,
    type: 'video',
    codec: over.codec ?? 'hevc',
    width: 1440,
    height: 1080,
    fps: over.fps ?? 60000 / 1001,
    frameRate: null,
    fieldOrder: null,
  };
  return { startTimeSec: null, durationSec: over.durationSec ?? 2773.3, streams: [video], video };
};

const profile = {
  id: 1,
  name: 'その他',
  fpsMode: 'cfr60' as const,
  deinterlace: 'bwdif' as const,
  qualityParams: { high: { qvbr: 32 }, standard: { qvbr: 36 }, long: { qvbr: 40 } },
  extraArgs: [],
};
const base = { videoPackets: 200, audioPackets: 50, dataPackets: 30 };

const input = (over: Partial<Parameters<typeof verifyConversion>[0]> = {}) => ({
  profile,
  source: {
    probe: probe({ codec: 'mpeg2video', fps: 30000 / 1001, durationSec: 2773.35 }),
    inspection: inspection({ ...base, teiAt: [5] }),
  },
  output: { probe: probe(), inspection: inspection({ ...base, videoType: 0x24 }) },
  videoDecodeErrors: null,
  ...over,
});

describe('verifyConversion', () => {
  it('合格：HEVC、59.94fps、差1秒以内、PIDの集合が同じ、TEI 0（元のTEIは問わない）', () => {
    const result = verifyConversion(input());
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.facts.durationDiffSec).toBeCloseTo(0.05, 1);
  });

  it('映像がHEVCでなければ不合格', () => {
    const result = verifyConversion(
      input({
        output: {
          probe: probe({ codec: 'mpeg2video' }),
          inspection: inspection({ ...base, videoType: 0x24 }),
        },
      }),
    );
    expect(result.failures.join()).toContain('HEVCでない');
  });

  it('フレームレートが59.94でなければ不合格（noneのときは問わない）', () => {
    const wrong = input({
      output: {
        probe: probe({ fps: 29.97 }),
        inspection: inspection({ ...base, videoType: 0x24 }),
      },
    });
    expect(verifyConversion(wrong).failures.join()).toContain('フレームレート');
    expect(verifyConversion({ ...wrong, profile: { ...profile, deinterlace: 'none' } }).ok).toBe(
      true,
    );
  });

  it('再生時間が1秒を超えてずれたら不合格', () => {
    const result = verifyConversion(
      input({
        output: {
          probe: probe({ durationSec: 2770 }),
          inspection: inspection({ ...base, videoType: 0x24 }),
        },
      }),
    );
    expect(result.failures.join()).toContain('秒ずれている');
  });

  it('出力のPMTにだけ、パケットのないPIDが増えても合格（tsreplaceの一時的なPMT）', () => {
    const result = verifyConversion(
      input({
        output: {
          probe: probe(),
          inspection: inspection({ ...base, videoType: 0x24, extraStreams: 1 }),
        },
      }),
    );
    expect(result.failures).toEqual([]);
  });

  it('元のPMTにあるPIDが出力から消えたら、パケットがなくても不合格', () => {
    const result = verifyConversion(
      input({
        source: {
          probe: probe({ codec: 'mpeg2video', fps: 30000 / 1001, durationSec: 2773.35 }),
          inspection: inspection({ ...base, extraStreams: 1 }),
        },
      }),
    );
    expect(result.failures.join()).toContain('映像以外のPID');
  });

  it('映像以外のPID・種類が変わったら不合格', () => {
    const result = verifyConversion(
      input({
        output: {
          probe: probe(),
          inspection: inspection({ ...base, videoType: 0x24, dataPid: 0x512 }),
        },
      }),
    );
    expect(result.failures.join()).toContain('映像以外のPID');
  });

  it('PMTの映像がHEVCでなければ不合格', () => {
    const result = verifyConversion(
      input({ output: { probe: probe(), inspection: inspection({ ...base, videoType: 0x02 }) } }),
    );
    expect(result.failures.join()).toContain('PMTの映像の種類');
  });

  it('出力にTEIが残っていたら不合格', () => {
    const result = verifyConversion(
      input({
        output: {
          probe: probe(),
          inspection: inspection({ ...base, videoType: 0x24, teiAt: [3] }),
        },
      }),
    );
    expect(result.failures.join()).toContain('TEI');
  });

  it('全編デコードの映像のエラーがあれば不合格、なければ（行わなければ）合格', () => {
    expect(verifyConversion(input({ videoDecodeErrors: 2 })).failures.join()).toContain(
      'デコードエラー',
    );
    expect(verifyConversion(input({ videoDecodeErrors: 0 })).ok).toBe(true);
  });
});
