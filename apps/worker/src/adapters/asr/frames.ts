/**
 * テロップの読み取りに使うコマの取り出し。
 *
 * ffmpeg 1本で、3秒おきのコマと、その前後0.5秒のコマ、前後のコマの縮めた絵を、1コマにつき1枚（1920×2160、bgr24）に
 * まとめて標準出力へ流す。絵は扱わず、決まった位置で切るだけ。呼び出す外部コマンドはffmpegで、呼び出しはここに閉じ込める。
 *
 * @see docs/design/transcript-search.md §8.1
 * @module
 */
import { findLowPriorityTools, lowPriority, type LowPriorityTools } from '../cm/priority';
import { runChecked } from '../process/run';

/** コマを取る間隔（ミリ秒） */
export const FRAME_STEP_MS = 3000;
/** コマの時刻の足し（ミリ秒）。コマnはn×3秒＋1.5秒（fpsの丸め） */
export const FRAME_OFFSET_MS = 1500;
/** tのコマA（1920×1080、bgr24）のバイト数 */
export const A_BYTES = 1920 * 1080 * 3;
/** 1920×540の段のバイト数。B|Cの段と、縮めたAhの段 */
export const ROW_BYTES = 1920 * 540 * 3;
/** 1枚のバイト数。A、B|Cの段、Ahの段の順 */
export const FRAME_BYTES = A_BYTES + 2 * ROW_BYTES;

/**
 * コマの番号から、コマの時刻を求める。
 *
 * @param n コマの番号（0から）
 * @returns 時刻（ミリ秒）
 */
export const frameMs = (n: number): number => FRAME_STEP_MS * n + FRAME_OFFSET_MS;

/**
 * ファイルから出るコマの数を見込む（進みの表示用。実際の数は読み終えてから分かる）
 *
 * @param durationMs ファイルの長さ（ミリ秒）
 * @returns コマの数
 */
export const expectedFrames = (durationMs: number): number =>
  durationMs < FRAME_OFFSET_MS ? 0 : Math.floor((durationMs - FRAME_OFFSET_MS) / FRAME_STEP_MS) + 1;

/**
 * コマを出すffmpegの引数。seekSecは入力の頭（format.start_time。音声の頭を含む）からの秒で、
 * 映像の頭からの秒に、最初の映像PTSとの差（readStartLeadSec）を足した値を渡す
 *
 * @param file 入力の録画ファイル
 * @param seekSec 読み始める位置（秒）。0以下ならシークしない
 * @returns ffmpegの引数
 */
export function telopFrameArgs(file: string, seekSec = 0): string[] {
  const graph = [
    '[0:v:0]setpts=PTS-STARTPTS,yadif=mode=0:deint=interlaced,split=3[x][y][z]',
    '[x]fps=1/3,scale=1920:1080,split[a][a2]',
    '[y]setpts=PTS+0.5/TB,fps=1/3,scale=960:540[b]',
    '[z]setpts=PTS-0.5/TB,fps=1/3,scale=960:540[c]',
    '[a2]scale=960:540:flags=area,pad=1920:540[ah]',
    '[b][c]hstack[bc];[a][bc][ah]vstack=inputs=3[out]',
  ].join(';');
  return [
    ...['-v', 'error', '-nostdin', '-threads', '2'],
    ...(seekSec > 0 ? ['-ss', seekSec.toFixed(3)] : []),
    ...['-i', file, '-an', '-sn', '-filter_complex', graph],
    ...['-map', '[out]', '-pix_fmt', 'bgr24', '-f', 'rawvideo', 'pipe:1'],
  ];
}

/**
 * 1枚から、前後のコマに渡す縮めた絵の段（Ah）を切り出す。
 *
 * @param frame 1枚（{@link FRAME_BYTES}）
 * @returns Ahの段（元のバッファを参照する）
 */
export const ahRow = (frame: Buffer): Buffer => frame.subarray(A_BYTES + ROW_BYTES);

/**
 * `/v1/ocr`の本体を作る。A、B|Cの段、前のコマの段、次のコマの段の順（番組の頭と終わりは省く）
 *
 * @param frame 読むコマの1枚
 * @param prevAh 前のコマのAhの段。番組の頭ならnull
 * @param nextAh 次のコマのAhの段。番組の終わりならnull
 * @returns 本体
 */
export function ocrBody(frame: Buffer, prevAh: Buffer | null, nextAh: Buffer | null): Buffer {
  return Buffer.concat([
    frame.subarray(0, A_BYTES + ROW_BYTES),
    ...(prevAh === null ? [] : [prevAh]),
    ...(nextAh === null ? [] : [nextAh]),
  ]);
}

/** {@link streamTelopFrames}の入力 */
export interface StreamFramesInput {
  /** ffmpegの実行ファイル */
  ffmpeg: string;
  /** 入力の録画ファイル */
  file: string;
  /** 読み始める位置（秒）。省略すると頭から */
  seekSec?: number;
  /** 中断のシグナル */
  signal?: AbortSignal;
  /** 省略するとioniceとniceをPATHから探す */
  priority?: LowPriorityTools;
  /** コマが1枚できるたびに、1つずつ順に呼ぶ。待つ間はffmpegの読み取りも止まる。投げるとffmpegを止める */
  onFrame: (frame: Buffer) => Promise<void> | void;
}

/**
 * コマを順に渡し、ffmpegが終わるまで待つ。HDDを頭から1回読むので、低い優先度で動かす
 *
 * @param input 入力
 */
export async function streamTelopFrames(input: StreamFramesInput): Promise<void> {
  const wrapped = lowPriority(
    input.priority ?? findLowPriorityTools(),
    input.ffmpeg,
    telopFrameArgs(input.file, input.seekSec),
  );
  let frame = Buffer.allocUnsafe(FRAME_BYTES);
  let filled = 0;
  await runChecked({
    command: wrapped.command,
    args: wrapped.args,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    onStdout: async (chunk) => {
      let at = 0;
      while (at < chunk.length) {
        const take = Math.min(chunk.length - at, FRAME_BYTES - filled);
        chunk.copy(frame, filled, at, at + take);
        filled += take;
        at += take;
        if (filled === FRAME_BYTES) {
          const done = frame;
          frame = Buffer.allocUnsafe(FRAME_BYTES);
          filled = 0;
          await input.onFrame(done);
        }
      }
    },
  });
}
