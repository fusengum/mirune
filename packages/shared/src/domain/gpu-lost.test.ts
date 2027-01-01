import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GPU_RECOVERY_POLICY,
  decideGpuRecovery,
  isGpuInputReadFailure,
  isGpuLostFailure,
  parseGpuAlert,
} from './index';

describe('isGpuLostFailure', () => {
  it('daemon-reloadのあとに起きる失敗の文を見分ける', () => {
    expect(isGpuLostFailure('Error: cuInit error:0x64 (CUDA_ERROR_NO_DEVICE).')).toBe(true);
    expect(isGpuLostFailure('Failed to initialize NVML: Unknown Error')).toBe(true);
  });

  it('ffmpegのCUDAの初期化の失敗も見分ける', () => {
    expect(
      isGpuLostFailure(
        '[AVHWDeviceContext @ 0x1] cu->cuInit(0) failed -> CUDA_ERROR_NO_DEVICE: no CUDA-capable device is detected',
      ),
    ).toBe(true);
    expect(isGpuLostFailure('no CUDA-capable device is detected')).toBe(true);
  });

  it('標準エラーの全体（複数行）の途中にあっても見分ける', () => {
    expect(
      isGpuLostFailure(
        'tsreplace が失敗した（終了コード1）\nNVEncC (x64) 9.40\nError: cuInit error:0x64 (CUDA_ERROR_NO_DEVICE).\n[stats] 100 frames',
      ),
    ).toBe(true);
  });

  it('GPUに関係しない失敗、空の値は見分けない', () => {
    expect(isGpuLostFailure('変換の検証に合格しなかった：長さ')).toBe(false);
    expect(isGpuLostFailure('INPUT: Error in reader: undefined behavior..')).toBe(false);
    expect(isGpuLostFailure('avsw: failed to send packet to video decoder')).toBe(false);
    expect(isGpuLostFailure('No space left on device')).toBe(false);
    expect(isGpuLostFailure('')).toBe(false);
    expect(isGpuLostFailure(null)).toBe(false);
    expect(isGpuLostFailure(undefined)).toBe(false);
  });

  it('元の映像の読み取りの失敗とは別の失敗として扱う', () => {
    const text = 'Error: cuInit error:0x64 (CUDA_ERROR_NO_DEVICE).';
    expect(isGpuLostFailure(text)).toBe(true);
    expect(isGpuInputReadFailure(text)).toBe(false);
  });
});

describe('decideGpuRecovery', () => {
  const policy = { maxRestarts: 3, windowMs: 60 * 60_000 };
  const NOW = Date.UTC(2026, 10, 11, 3, 0, 0);
  const minutesAgo = (m: number) => NOW - m * 60_000;

  it('履歴がなければ再起動し、今回を履歴に加える', () => {
    expect(decideGpuRecovery([], NOW, policy)).toEqual({ action: 'restart', history: [NOW] });
  });

  it('窓の中の回数が上限に満たなければ再起動する', () => {
    const decision = decideGpuRecovery([minutesAgo(30), minutesAgo(10)], NOW, policy);
    expect(decision).toEqual({
      action: 'restart',
      history: [minutesAgo(30), minutesAgo(10), NOW],
    });
  });

  it('窓の中の回数が上限に達していたら再起動しない', () => {
    const history = [minutesAgo(50), minutesAgo(30), minutesAgo(10)];
    expect(decideGpuRecovery(history, NOW, policy)).toEqual({
      action: 'give_up',
      history,
      restarts: 3,
    });
  });

  it('窓より古い履歴は数えない（時間が経てば、また立て直す）', () => {
    const decision = decideGpuRecovery(
      [minutesAgo(200), minutesAgo(130), minutesAgo(61), minutesAgo(10)],
      NOW,
      policy,
    );
    expect(decision).toEqual({ action: 'restart', history: [minutesAgo(10), NOW] });
  });

  it('窓のちょうど端（窓の長さと同じ古さ）は数えない', () => {
    const decision = decideGpuRecovery(
      [minutesAgo(60), minutesAgo(40), minutesAgo(20)],
      NOW,
      policy,
    );
    expect(decision.action).toBe('restart');
  });

  it('未来の時刻や数でない値は捨てる', () => {
    const decision = decideGpuRecovery([NOW + 1000, Number.NaN, minutesAgo(5)], NOW, policy);
    expect(decision).toEqual({ action: 'restart', history: [minutesAgo(5), NOW] });
  });

  it('既定は1時間に3回まで', () => {
    expect(DEFAULT_GPU_RECOVERY_POLICY).toEqual({ maxRestarts: 3, windowMs: 3_600_000 });
  });
});

describe('parseGpuAlert', () => {
  const alert = {
    kind: 'gave_up',
    worker: 'recording-server',
    restarts: 3,
    windowMinutes: 60,
    source: 'convert',
    at: 1_700_000_000_000,
  };

  it('積んだ出来事を読む', () => {
    expect(parseGpuAlert(JSON.stringify(alert))).toEqual(alert);
  });

  it('形が違うもの、JSONでないものはnull', () => {
    expect(parseGpuAlert('')).toBeNull();
    expect(parseGpuAlert('not json')).toBeNull();
    expect(parseGpuAlert('[]')).toBeNull();
    expect(parseGpuAlert(JSON.stringify({ ...alert, kind: 'other' }))).toBeNull();
    expect(parseGpuAlert(JSON.stringify({ ...alert, worker: '' }))).toBeNull();
    expect(parseGpuAlert(JSON.stringify({ ...alert, source: 'elsewhere' }))).toBeNull();
    expect(parseGpuAlert(JSON.stringify({ ...alert, restarts: '3' }))).toBeNull();
  });
});
