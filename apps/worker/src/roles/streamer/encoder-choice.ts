/**
 * 再生のための映像の変換に使うエンコーダー（NVENC、VA-API、ソフトウェア）を決める。
 *
 * 呼び出す外部コマンドはffmpeg（`-encoders`の一覧と、h264_vaapiの試しの変換）。
 * 決めた結果はstreamerのセッションの開始（starter.ts）が使う。キューは使わない。
 *
 * @see docs/design/encoders.md
 * @module
 */
import { existsSync } from 'node:fs';
import { type EncodeBackend, parseWorkerSettings } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import { findRenderNode } from '../../adapters/encoders/render-node';
import { type StreamEncoder } from '../../adapters/ffmpeg/transcode';
import { run } from '../../adapters/process/run';

/**
 * コンテナにGPUが渡されているかを見るデバイス。LinuxはNVIDIA Container Toolkitが /dev/nvidiactl を、
 * Windows（WSL2）は準仮想化のGPUの /dev/dxg を渡す（WSL2には /dev/nvidia* がない。docs/design/windows.md §6.1）
 */
const GPU_DEVICE_NODES = ['/dev/nvidiactl', '/dev/dxg'];

/**
 * VA-API（IntelとAMDのGPU）が使えるか。レンダーノードを渡して、ffmpegで合成の映像を1秒変換して試す
 * （h264_vaapiが通れば、再生の変換に使える）。ノードがなければ試さずfalse
 *
 * @param ffmpeg ffmpegのパス
 * @param node レンダーノードのパス。なければnull
 * @returns 試しの変換が通ればtrue
 */
export async function probeVaapi(ffmpeg: string, node: string | null): Promise<boolean> {
  if (node === null) return false;
  try {
    const result = await run({
      command: ffmpeg,
      args: [
        ...['-hide_banner', '-v', 'error', '-nostdin', '-vaapi_device', node],
        ...['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=1'],
        ...['-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi', '-f', 'null', '-'],
      ],
      timeoutMs: 15_000,
    });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

/** VA-APIの試しの変換の依存（テストで差し替える） */
export interface VaapiProbe {
  /** レンダーノードのパス。なければnull */
  node: string | null;
  /** 試しの変換 */
  probe: (ffmpeg: string, node: string | null) => Promise<boolean>;
}

/**
 * 既定のVA-APIの試しの依存を作る（レンダーノードを探して、{@link probeVaapi}で試す）
 *
 * @returns レンダーノードと、試しの変換
 */
const defaultVaapi = (): VaapiProbe => ({ node: findRenderNode(), probe: probeVaapi });

/**
 * VA-APIが試しの変換で通ればvaapi、通らなければソフトウェアを選ぶ
 *
 * @param ffmpeg ffmpegのパス
 * @param vaapi 試しの変換の依存
 * @returns 使うエンコーダー
 */
export async function detectVaapi(
  ffmpeg: string,
  vaapi: VaapiProbe = defaultVaapi(),
): Promise<'vaapi' | 'software'> {
  return (await vaapi.probe(ffmpeg, vaapi.node)) ? 'vaapi' : 'software';
}

/**
 * ffmpegのh264_nvencがあり、GPUのデバイスが見えていればNVENC。なければVA-API（IntelとAMD。試しの変換が通るとき）、
 * それもなければCPU（libx264）
 *
 * @param ffmpeg ffmpegのパス
 * @param setting 環境変数の設定。`auto`なら見えているGPUから決める
 * @param deviceExists デバイスの有無を調べる関数（試験用）
 * @param vaapi VA-APIの試しの変換の依存
 * @returns 使うエンコーダー
 */
export async function detectEncoder(
  ffmpeg: string,
  setting: 'auto' | StreamEncoder,
  deviceExists: (path: string) => boolean = existsSync,
  vaapi?: VaapiProbe,
): Promise<StreamEncoder> {
  if (setting !== 'auto') return setting;
  if (GPU_DEVICE_NODES.some((node) => deviceExists(node))) {
    try {
      const result = await run({
        command: ffmpeg,
        args: ['-hide_banner', '-encoders'],
        captureStdout: true,
        timeoutMs: 15_000,
      });
      if (result.stdout.includes('h264_nvenc')) return 'nvenc';
    } catch {
      // NVENCが見つからないときは、次の候補を試す
    }
  }
  return detectVaapi(ffmpeg, vaapi);
}

/**
 * 設定画面の「再生のための映像の変換に使うエンコーダー」（workers.stream_backend）と環境変数から、使うエンコーダーを決める。
 * 画面でNVIDIAのGPUかソフトウェアを選んでいればそれを使う（環境変数より優先）。IntelかAMDのGPUを選んでいれば、
 * VA-APIの試しの変換が通ればVA-API、通らなければソフトウェア。自動なら環境変数、それも自動なら見えているGPUから決める
 *
 * @param ffmpeg ffmpegのパス
 * @param screen 画面で選んだエンコーダー
 * @param envSetting 環境変数の設定
 * @param detect 見えているGPUから決める関数（試験用）
 * @param detectVa VA-APIの検出（試験用）
 * @returns 使うエンコーダー
 */
export async function resolveStreamEncoder(
  ffmpeg: string,
  screen: EncodeBackend,
  envSetting: 'auto' | StreamEncoder,
  detect: typeof detectEncoder = detectEncoder,
  detectVa: typeof detectVaapi = detectVaapi,
): Promise<StreamEncoder> {
  if (screen === 'nvenc' || screen === 'software') return screen;
  if (screen === 'qsv' || screen === 'amf') return detectVa(ffmpeg);
  return detect(ffmpeg, envSetting);
}

/**
 * Redisの設定のhash（encoderと同じもの）から、画面で選んだ再生用のエンコーダーを読む
 *
 * @param redis Redisの接続
 * @param workerName workerの名前
 * @returns 画面で選んだエンコーダー。なければ・読めなければ`auto`
 */
export async function readStreamBackend(
  redis: { hgetall: (key: string) => Promise<Record<string, string>> },
  workerName: string,
): Promise<EncodeBackend> {
  const settings = parseWorkerSettings(await redis.hgetall(redisKeys.workerSettings(workerName)));
  return settings?.streamBackend ?? 'auto';
}
