/**
 * キャプチャ。再生している実体の、記録の秒の位置の1枚を元の映像から取り出し、字幕の絵があれば重ねて、
 * archiveのcaptures/<UUID>.jpgに書く。
 *
 * 1. 1枚をPNG（劣化なし）に取り出す。変換済みは入力の側の-ss、DRは位置の少し手前から読んで標準入力に流し、出力の側の-ss
 * 2. PNGをJPEGにする（字幕の絵は、1の大きさに伸ばして重ねる）
 *
 * 呼び出す外部コマンドはffmpeg。GPUは使わない。1つずつ行い、処理中に来た依頼は断る（待たせない）。
 * webが`@mirune/shared/playback`の`CaptureRequest`をstreamerのHTTPに送って呼び出す。キューは使わない。
 *
 * @see docs/design/capture.md §3
 * @module
 */
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import {
  CAPTURE_DIR,
  type CaptureRequest,
  type CaptureResponse,
  captureFileSchema,
} from '@mirune/shared/playback';
import { createLeadTrimmer } from '../../adapters/playback/lead-trim';
import { locateByTime } from '../../adapters/playback/locate';
import type { RecordReader } from '../../adapters/playback/record-reader';
import { ptsDiffSec, readFirstVideoPts } from '../../adapters/playback/ts-time';
import { run } from '../../adapters/process/run';
import { PathRejected, removeFileInside, resolveExistingFileInside } from '../../adapters/storage';
import { type BroadcastInputDeps, createBroadcastInputs } from './broadcast-input';
import { StreamerFailure } from './sessions';

/** DRで、撮る位置のこの秒数だけ手前から読む（そこから復号して、撮る位置まで進める） */
const LEAD_SEC = 2;
/** DRで、撮る位置からこの秒数だけ先まで読む（位置の推定の誤差の分） */
const TAIL_SEC = 2;
/** DRで読む長さの下限（バイト） */
const MIN_READ_BYTES = 4 * 1024 * 1024;
/** DRで読む長さの上限（バイト） */
const MAX_READ_BYTES = 48 * 1024 * 1024;
/** 位置の最初の映像PTSを読むために覗くバイト数 */
const PEEK_BYTES = 256 * 1024;
/** 映像PTSが見つからないときに、読み直すバイト数 */
const PEEK_RETRY_BYTES = 2 * 1024 * 1024;
/** ffmpegの1回の上限 */
const FFMPEG_TIMEOUT_MS = 20_000;

/** 映像の1枚を、インターレースなら解除して、表示の比率の幅に直すffmpegのフィルター（高さはそのまま。縮めない） */
export const CAPTURE_FILTER =
  'bwdif=mode=send_frame:parity=auto:deint=interlaced,scale=trunc(ih*dar/2)*2:ih,setsar=1';

/**
 * 変換済みのファイルで、撮る位置のこの秒数だけ手前に入力の側で移り、そこから復号して撮る位置まで進める。
 * 変換済みのHEVCは、入力の側の-ssだけでは参照の欠けたフレームから復号して灰色の絵になる（Iフレームは1.5秒ごとだが、
 * 移った先がその途中になる）。Iフレームの間隔より長くとる
 */
export const FILE_LEAD_SEC = 3;

/**
 * 1枚をPNGに取り出すffmpegの引数を作る。fileは入力の側の-ssで手前に移ってから出力の側の-ss、pipeは出力の側の-ss（標準入力のDR）
 *
 * @param input 入力の種類（変換済みのファイル、標準入力）と、撮る位置（秒）
 * @param output 書き出すPNGのパス
 * @returns ffmpegの引数
 */
export function frameArgs(
  input: { kind: 'file'; path: string; seekSec: number } | { kind: 'pipe'; seekSec: number },
  output: string,
): string[] {
  const at = Math.max(0, input.seekSec);
  const inputSeek = input.kind === 'file' ? Math.max(0, at - FILE_LEAD_SEC) : 0;
  return [
    '-v',
    'error',
    '-y',
    ...(input.kind === 'file'
      ? [...(inputSeek > 0 ? ['-ss', inputSeek.toFixed(3)] : []), '-i', input.path]
      : ['-i', 'pipe:0']),
    '-ss',
    (at - inputSeek).toFixed(3),
    '-map',
    '0:v:0',
    '-an',
    '-sn',
    '-dn',
    '-frames:v',
    '1',
    '-vf',
    CAPTURE_FILTER,
    '-c:v',
    'png',
    output,
  ];
}

/**
 * PNGをJPEGにするffmpegの引数を作る。字幕の絵（overlay）は、映像の大きさ（width×height）に伸ばして重ねる
 *
 * @param input 取り出したPNG、字幕の絵のPNG（なければnull）、映像の大きさ、書き出すJPEGのパス
 * @returns ffmpegの引数
 */
export function jpegArgs(input: {
  frame: string;
  overlay: string | null;
  width: number;
  height: number;
  output: string;
}): string[] {
  const overlay =
    input.overlay === null
      ? []
      : [
          '-i',
          input.overlay,
          '-filter_complex',
          `[1:v]scale=${input.width}:${input.height}[ov];[0:v][ov]overlay=format=auto`,
        ];
  return [
    '-v',
    'error',
    '-y',
    '-i',
    input.frame,
    ...overlay,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    input.output,
  ];
}

/**
 * PNGの大きさ（IHDR）を読む
 *
 * @param bytes PNGの先頭のバイト列
 * @returns 幅と高さ（ピクセル）。PNGでなければnull
 */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || signature.some((b, i) => bytes[i] !== b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * ファイルの先頭を読む
 *
 * @param path ファイルのパス
 * @param length 読むバイト数
 * @returns 読めたバイト列
 */
async function readHead(path: string, length: number): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** {@link createCaptureService}の依存 */
export interface CaptureServiceDeps extends BroadcastInputDeps {
  /** ffmpegのパス */
  ffmpeg: string;
}

/** キャプチャの依頼を処理するサービス */
export interface CaptureService {
  /** 1枚を撮ってarchiveに書く */
  capture: (request: CaptureRequest) => Promise<CaptureResponse>;
  /** captures/の下のファイルを消す。名前の形が違えばinvalid_request */
  remove: (file: string) => Promise<'removed' | 'missing'>;
}

/**
 * キャプチャのサービスを作る
 *
 * @param deps ディレクトリ、mirakcのクライアント、ffmpegのパス
 * @returns 撮る関数と、消す関数
 */
export function createCaptureService(deps: CaptureServiceDeps): CaptureService {
  const { log } = deps;
  const dir = join(deps.archiveRoot, CAPTURE_DIR);
  const inputs = createBroadcastInputs(deps);
  let busy = false;

  /**
   * ffmpegを実行する
   *
   * @param args ffmpegの引数
   * @param onStdin 標準入力に流す処理。なければ流さない
   * @throws ffmpegが失敗したとき（{@link StreamerFailure}）
   */
  async function ffmpeg(args: string[], onStdin?: (stdin: Writable) => void): Promise<void> {
    const result = await run({
      command: deps.ffmpeg,
      args,
      timeoutMs: FFMPEG_TIMEOUT_MS,
      ...(onStdin === undefined ? {} : { onStdin }),
    });
    if (result.exitCode !== 0) {
      throw new StreamerFailure(
        'start_failed',
        `キャプチャのffmpegが失敗した：${result.stderrTail.slice(-300)}`,
      );
    }
  }

  /**
   * 記録の先頭の映像のPTSを読む
   *
   * @param reader 記録の読み手
   * @param signal 中止のシグナル
   * @returns 映像のPTS。見つからなければnull
   */
  async function firstPts(reader: RecordReader, signal: AbortSignal): Promise<number | null> {
    return (
      readFirstVideoPts(await reader.peek(0, PEEK_BYTES, signal)) ??
      readFirstVideoPts(await reader.peek(0, PEEK_RETRY_BYTES, signal))
    );
  }

  /**
   * DR：撮る位置の少し手前を探し、そこから読んで標準入力に流して1枚を取り出す
   *
   * @param reader 記録の読み手
   * @param atSec 記録の頭からの、撮る位置（秒）
   * @param output 書き出すPNGのパス
   * @param signal 中止のシグナル
   * @throws 撮る位置がまだ読めないとき（{@link StreamerFailure}）
   */
  async function frameFromRecord(
    reader: RecordReader,
    atSec: number,
    output: string,
    signal: AbortSignal,
  ): Promise<void> {
    const head = reader.head;
    const snapshot = await reader.snapshot();
    const first = await firstPts(reader, signal);
    let startRel = 0;
    let actualSec = 0;
    const targetSec = Math.max(0, atSec - LEAD_SEC);
    if (targetSec > 0 && head.sizeBytes > 0 && head.durationSec > 0 && first !== null) {
      const located = await locateByTime({
        targetSec,
        sizeBytes: head.sizeBytes,
        durationSec: head.durationSec,
        probe: async (rel) => {
          const pts = readFirstVideoPts(await reader.peek(rel, PEEK_BYTES, signal));
          return pts === null ? null : ptsDiffSec(pts, first);
        },
      });
      startRel = located.rel;
      actualSec = Math.max(0, located.actualSec);
    }
    const rate = head.durationSec > 0 ? head.sizeBytes / head.durationSec : 0;
    const wantBytes = Math.ceil((atSec - actualSec + TAIL_SEC) * rate);
    const length = Math.min(MAX_READ_BYTES, Math.max(MIN_READ_BYTES, wantBytes));
    const endRel = Math.min(snapshot.readableBytes, startRel + length);
    if (endRel <= startRel)
      throw new StreamerFailure('source_unavailable', '撮る位置がまだ読めない');
    const startBytes = await reader.peek(startRel, PEEK_BYTES, signal);
    const startVideoPts = readFirstVideoPts(startBytes);
    // 再生と同じく、始める位置の最初の映像を0秒にする（それより前の時刻の音声・字幕のPESを流さない）
    const trimmer = startVideoPts === null ? null : createLeadTrimmer(startVideoPts);
    const source = await reader.open(startRel, endRel, signal);
    await ffmpeg(frameArgs({ kind: 'pipe', seekSec: atSec - actualSec }, output), (stdin) => {
      void (async () => {
        try {
          for await (const chunk of source as AsyncIterable<Buffer>) {
            const out = trimmer === null ? chunk : trimmer.push(chunk);
            if (!stdin.write(out)) await new Promise((resolve) => stdin.once('drain', resolve));
            if (stdin.destroyed) break;
          }
        } catch {
          // ffmpegが1枚を書いて先に閉じた（EPIPE）、または読み手が止まった。結果はffmpegの終了で分かる
        } finally {
          source.destroy();
          stdin.end();
        }
      })();
    });
  }

  /**
   * 依頼の実体から1枚をPNGに取り出す
   *
   * @param request キャプチャの依頼
   * @param output 書き出すPNGのパス
   * @param signal 中止のシグナル
   */
  async function frame(
    request: CaptureRequest,
    output: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (request.source === 'converted') {
      let path: string;
      try {
        path = await resolveExistingFileInside(deps.archiveRoot, request.path);
      } catch (error) {
        if (error instanceof PathRejected) throw new StreamerFailure(error.code, error.message);
        throw error;
      }
      await ffmpeg(frameArgs({ kind: 'file', path, seekSec: request.atSec }, output));
      return;
    }
    const input =
      request.source === 'broadcast'
        ? await inputs.openTimeshift(request)
        : request.source === 'broadcast_copy'
          ? await inputs.openCopy(request)
          : await inputs.openDetached(request);
    await frameFromRecord(input.reader, request.atSec, output, signal);
  }

  async function capture(request: CaptureRequest): Promise<CaptureResponse> {
    if (busy) throw new StreamerFailure('capture_busy', 'ほかのキャプチャを処理している');
    busy = true;
    const id = randomUUID();
    const file = `${id}.jpg`;
    const framePath = join(dir, `.${id}.frame.png`);
    const overlayPath = join(dir, `.${id}.overlay.png`);
    const partPath = join(dir, `.${id}.part.jpg`);
    const controller = new AbortController();
    const startedAt = performance.now();
    try {
      await mkdir(dir, { recursive: true, mode: 0o755 });
      await frame(request, framePath, controller.signal);
      const size = pngSize(await readHead(framePath, 32));
      if (size === null) throw new StreamerFailure('start_failed', '撮った1枚を読めない');
      let overlay: string | null = null;
      if (request.overlayPng !== undefined) {
        const bytes = Buffer.from(request.overlayPng, 'base64');
        if (pngSize(bytes) === null) {
          throw new StreamerFailure('invalid_request', '字幕の絵がPNGでない');
        }
        await writeFile(overlayPath, bytes);
        overlay = overlayPath;
      }
      await ffmpeg(jpegArgs({ frame: framePath, overlay, ...size, output: partPath }));
      await rename(partPath, join(dir, file));
      const { size: sizeBytes } = await stat(join(dir, file));
      log.info(
        {
          mediaId: request.mediaId,
          source: request.source,
          atSec: request.atSec,
          overlay: overlay !== null,
          ...size,
          sizeBytes,
          ms: Math.round(performance.now() - startedAt),
        },
        'キャプチャした',
      );
      return { file: captureFileSchema.parse(file), ...size, sizeBytes };
    } finally {
      controller.abort();
      busy = false;
      await Promise.all(
        [framePath, overlayPath, partPath].map((path) =>
          rm(path, { force: true }).catch(() => undefined),
        ),
      );
    }
  }

  async function remove(file: string): Promise<'removed' | 'missing'> {
    if (!captureFileSchema.safeParse(file).success) {
      throw new StreamerFailure('invalid_request', 'キャプチャのファイル名の形が違う');
    }
    try {
      return await removeFileInside([dir], join(dir, file));
    } catch (error) {
      if (error instanceof PathRejected) throw new StreamerFailure(error.code, error.message);
      throw error;
    }
  }

  return { capture, remove };
}
