/**
 * 変換の失敗の診断と、結果の要約。
 *
 * 変換のジョブ（`convert-stages.ts`）が、失敗の原因の判定と、metricsに残す値の組み立てに使う。
 * 外部コマンドは呼び出さない。
 *
 * @module
 */
import { isGpuLostFailure } from '@mirune/shared/domain';
import { type ProbeResult, hasCaptionStream } from '../adapters/ffmpeg/ffprobe';
import { CommandError } from '../adapters/process/run';
import { errorsWithin, type TsInspection } from '../adapters/tsinspect';

/**
 * 外部コマンドの失敗が、GPUを見失ったことによるものなら、その行（記録用）を返す。そうでなければnull。
 * 標準エラーの末尾の全体で見る（失敗の文の抜粋は、止まった理由の行が5行を超えると落ちることがある）。
 *
 * @param error 外部コマンドの失敗（`CommandError`以外も受ける）
 * @returns GPUを見失った行の先頭200文字。そうでなければnull
 */
export function gpuLostDetail(error: unknown): string | null {
  const text =
    error instanceof CommandError ? `${error.result.stderrTail}\n${error.message}` : String(error);
  if (!isGpuLostFailure(text)) return null;
  const line = text.split(/[\r\n]+/).find((l) => isGpuLostFailure(l));
  return (line ?? text).trim().slice(0, 200);
}

/**
 * 元の映像の乱れ。window（記録の先頭からの経過ミリ秒）があり、乱れの時刻が分かれば、その範囲の乱れだけ。
 * 時刻が分からない（PCRが読めない）ときは記録全体。excludedは、範囲の外の乱れを除いたか。
 *
 * @param inspection 元のTSの検査の結果
 * @param window 番組の範囲（記録の先頭からの経過ミリ秒）。分からなければundefined
 * @returns 範囲の中のTEIとCCエラーの数と、範囲の外を除いたか
 */
export function errorsInProgram(
  inspection: TsInspection,
  window: { fromMs: number; toMs: number } | undefined,
): { tei: number; ccErrors: number; excluded: boolean } {
  const whole = { tei: inspection.tei, ccErrors: inspection.ccErrors, excluded: false };
  if (window === undefined) return whole;
  // 範囲に少しでもかかる秒は数える（秒の境目で本物の乱れを落とさない）
  const inside = errorsWithin(
    inspection,
    Math.floor(window.fromMs / 1000),
    Math.ceil(window.toMs / 1000),
  );
  if (inside === null) return whole;
  return {
    ...inside,
    excluded: inside.tei !== inspection.tei || inside.ccErrors !== inspection.ccErrors,
  };
}

/**
 * 元の映像の検査の結果を、ジョブのmetricsに残す形に要約する。
 *
 * @param probe ffprobeの結果
 * @param inspection TSの検査の結果
 * @returns 再生時間・映像・ストリーム数・字幕の有無・パケット数・PID数
 */
export function summarize(probe: ProbeResult, inspection: TsInspection): Record<string, unknown> {
  return {
    durationSec: probe.durationSec,
    video: probe.video,
    streams: probe.streams.length,
    // 字幕があるか（番組の字幕の有無はここから決める。放送の番組情報にはない）
    hasCaption: hasCaptionStream(probe),
    packets: inspection.packets,
    pids: [...inspection.pids.keys()].length,
  };
}
