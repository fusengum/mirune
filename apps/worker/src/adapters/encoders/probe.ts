/**
 * エンコーダーが実際に動くかの確かめ（試しの変換）。
 *
 * 呼び出す外部コマンドはffmpeg（試しの入力を作る）と、エンコーダー（NVEncC、QSVEncC、VCEEncC）。
 * プロセスの中で1つのエンコーダーにつき1回だけ試す。
 *
 * @see docs/design/encoders.md §5.1
 * @module
 */
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type EncoderId, defaultQualityParams } from '@mirune/shared/domain';
import { type GpuProbeResult, probeNvidiaGpu } from '../gpu';
import { runChecked } from '../process/run';
import { createNvencEncoder } from './nvencc';
import { createQsvEncoder } from './qsvencc';
import { type EncoderTools, availableEncoders } from './select';
import type { VideoEncoder } from './types';
import { createVceEncoder } from './vceencc';

/**
 * 試しの変換を行う。放送と同じ形の映像（MPEG-2のインターレース、TS）を1秒、本番と同じ引数で変換する。GPUの世代が古い、
 * ドライバーがない、引数が通らない、を起動のときに見つける
 *
 * @param encoder 試すエンコーダー
 * @param ffmpeg ffmpegの実行ファイル（試しの入力を作る）
 * @returns 変換できて、出力が空でなければtrue。失敗したらfalse（例外は投げない）
 */
export async function probeEncoder(encoder: VideoEncoder, ffmpeg: string): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'mirune-probe-'));
  const input = join(dir, 'in.ts');
  const output = join(dir, 'out.ts');
  try {
    await runChecked({
      command: ffmpeg,
      args: [
        ...['-v', 'error', '-nostdin', '-f', 'lavfi'],
        ...['-i', 'testsrc2=size=1440x1080:rate=30000/1001:duration=1'],
        ...['-c:v', 'mpeg2video', '-b:v', '10M', '-flags', '+ildct+ilme', '-f', 'mpegts', input],
      ],
      timeoutMs: 30_000,
    });
    await runChecked({
      command: encoder.command,
      args: encoder.args({
        profile: {
          id: 1,
          name: '試し',
          fpsMode: 'cfr60',
          deinterlace: 'bwdif',
          qualityParams: defaultQualityParams,
          extraArgs: [],
        },
        quality: 'standard',
        input,
        output,
        decoder: 'auto',
        inputFrameRate: '30000/1001',
      }),
      timeoutMs: 60_000,
    });
    return (await stat(output)).size > 0;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const probed = new Map<string, Promise<boolean>>();

/**
 * 1つのエンコーダーにつき、プロセスの中で1回だけ試す（encoderとcoordinatorの両方が聞く）
 *
 * @param encoder 試すエンコーダー
 * @param ffmpeg ffmpegの実行ファイル
 * @returns 試しの変換が通ったか（`probeEncoder`の結果）
 */
function probeOnce(encoder: VideoEncoder, ffmpeg: string): Promise<boolean> {
  const found = probed.get(encoder.command) ?? probeEncoder(encoder, ffmpeg);
  probed.set(encoder.command, found);
  return found;
}

/**
 * このマシンで実際に変換できるエンコーダーを挙げる。ツールとGPUが見えていても、試しの変換が通らないものは除く
 * （NVENCのないGPU、HEVCを作れない古い世代、ドライバーがないなど）。
 * NVENCは、GPUが見えている（nvidia-smiが通る）のに試しが通らないときだけ除く。GPUを見失っているだけなら残し、
 * 立て直し（docs/design/skeleton.md §2.2.1）に任せる
 *
 * @param tools 見つかったツールのパス
 * @param probe 試しの変換。省略すると、プロセスの中で1回だけ試す
 * @param gpu NVIDIAのGPUの確認。省略するとnvidia-smiを使う
 * @returns 使えるエンコーダー
 */
export async function usableEncoders(
  tools: EncoderTools,
  probe: typeof probeEncoder = probeOnce,
  gpu: () => Promise<GpuProbeResult> = () => probeNvidiaGpu('nvidia-smi'),
): Promise<EncoderId[]> {
  const usable: EncoderId[] = [];
  for (const id of availableEncoders(tools)) {
    const encoder =
      id === 'nvenc' && tools.nvencc !== null
        ? createNvencEncoder(tools.nvencc)
        : id === 'qsv' && tools.qsvencc !== null
          ? createQsvEncoder(tools.qsvencc)
          : id === 'amf' && tools.vceencc !== null
            ? createVceEncoder(tools.vceencc)
            : null;
    if (encoder === null || tools.ffmpeg === null || (await probe(encoder, tools.ffmpeg))) {
      usable.push(id);
    } else if (id === 'nvenc' && (await gpu()).state !== 'ok') {
      usable.push(id);
    }
  }
  return usable;
}
