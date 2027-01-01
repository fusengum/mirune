/**
 * 文字起こし用の音声（PCM）の作成と読み出し。
 *
 * 録画の第1音声を16kHz・モノラル・s16leのPCMにして作業領域に置き、300秒ずつ読み出してasrに渡す。
 * 呼び出す外部コマンドはffmpeg（PCMの作成）とffprobe（第1音声の最初のPTS）で、呼び出しはここに閉じ込める。
 *
 * @see docs/design/transcript-search.md §7.3
 * @module
 */
import { mkdir, open, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { type TranscriptChunk } from '@mirune/shared/domain';
import { findLowPriorityTools, lowPriority, type LowPriorityTools } from '../cm/priority';
import { PTS_HZ } from '../playback/ts-time';
import { CommandError, runChecked } from '../process/run';

/** PCMの標本化周波数（Hz）。asrに渡すPCMの形式 */
export const PCM_SAMPLE_RATE = 16_000;
/** s16leのモノラル。1ミリ秒あたりのバイト数 */
export const PCM_BYTES_PER_MS = (PCM_SAMPLE_RATE * 2) / 1000;

/**
 * 第1音声をPCMにするffmpegの引数を作る。PCMの頭は、最初に読めた音声の標本（時刻の直しに`audioStartPts`をそのまま使う。
 * 頭のフレームが読めない録画では、約21ミリ秒早くなる）。途中の欠け（async=1）は無音で埋めて、時刻がずれないようにする。
 * `first_pts`は付けない。音声の形式が途中で変わるとffmpegはフィルターを作り直し、そのたびに時刻0から無音で埋め直すため。
 * `keepFilters`はフィルターを作り直さない（受信の欠けで壊れたフレームが、19chのような変換できない形式で出る録画用）。
 * 形式が正しく変わる録画では失敗するので、作り直しで止まったときのやり直しにだけ使う
 *
 * @param file 入力の録画ファイル
 * @param out 出力するPCMのパス
 * @param keepFilters フィルターを作り直さないか
 * @returns ffmpegの引数
 */
export function pcmExtractArgs(file: string, out: string, keepFilters = false): string[] {
  const input = keepFilters ? ['-reinit_filter', '0', '-i', file] : ['-i', file];
  return [
    ...['-v', 'error', '-nostdin', '-y', ...input],
    ...['-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(PCM_SAMPLE_RATE)],
    ...['-af', 'aresample=async=1', '-f', 's16le', out],
  ];
}

const probeSchema = z.object({
  streams: z
    .array(
      z.object({
        start_pts: z.number().optional(),
        time_base: z.string().optional(),
      }),
    )
    .default([]),
});

/**
 * ffprobeの出力から、第1音声の最初のPTS（90kHz）を読む。音声がなければnull。
 * time_baseが1/90000でなければ（MPEG-TS以外）、90kHzに直す
 *
 * @param json ffprobeの`-of json`の出力を`JSON.parse`したもの
 * @returns 第1音声の最初のPTS（90kHz）。音声のストリームがなければnull
 * @throws 最初のPTSやtime_baseが読めないとき
 */
export function parseAudioStartPts(json: unknown): number | null {
  const stream = probeSchema.parse(json).streams[0];
  if (stream === undefined) return null;
  if (stream.start_pts === undefined) throw new Error('第1音声の最初のPTSを読めない');
  const [num, den] = (stream.time_base ?? '1/90000').split('/').map(Number);
  if (num === undefined || den === undefined || !(den > 0)) {
    throw new Error(`第1音声のtime_baseを読めない（${stream.time_base}）`);
  }
  return Math.round((stream.start_pts * num * PTS_HZ) / den);
}

/**
 * ffprobeで、第1音声の最初のPTSを読む。
 *
 * @param ffprobe ffprobeの実行ファイル
 * @param file 読む録画ファイル
 * @returns 第1音声の最初のPTS（90kHz）。音声がなければnull
 */
export async function probeAudioStartPts(ffprobe: string, file: string): Promise<number | null> {
  const result = await runChecked({
    command: ffprobe,
    args: [
      ...['-v', 'error', '-select_streams', 'a:0'],
      ...['-show_entries', 'stream=start_pts,time_base', '-of', 'json', file],
    ],
    captureStdout: true,
    timeoutMs: 10 * 60_000,
  });
  return parseAudioStartPts(JSON.parse(result.stdout));
}

/** {@link extractPcm}の入力 */
export interface ExtractPcmInput {
  /** ffmpegの実行ファイル */
  ffmpeg: string;
  /** 入力の録画ファイル */
  file: string;
  /** 作る場所（親のディレクトリはなければ作る） */
  out: string;
  signal?: AbortSignal;
  /** 省略するとioniceとniceをPATHから探す（見つからなければ付けない） */
  priority?: LowPriorityTools;
}

/**
 * PCMを作り、長さを返す。HDDを頭から1回読むので、低い優先度で動かす
 *
 * @param input 入力
 * @returns PCMの長さ（ミリ秒）
 */
export async function extractPcm(input: ExtractPcmInput): Promise<number> {
  await mkdir(dirname(input.out), { recursive: true });
  const priority = input.priority ?? findLowPriorityTools();
  const extract = async (keepFilters: boolean) => {
    // 途中で止まったファイルを、できあがりと取り違えて使い回さないよう、終わってから名前を付ける
    const wrapped = lowPriority(
      priority,
      input.ffmpeg,
      pcmExtractArgs(input.file, `${input.out}.part`, keepFilters),
    );
    await runChecked({
      command: wrapped.command,
      args: wrapped.args,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  };
  try {
    await extract(false);
  } catch (error) {
    const reinitFailed =
      error instanceof CommandError && error.result.stderrTail.includes(REINIT_FAILED);
    if (!reinitFailed) throw error;
    await extract(true);
  }
  await rename(`${input.out}.part`, input.out);
  return pcmDurationMs((await stat(input.out)).size);
}

/** ffmpegがフィルターを作り直せずに止まったときの行（壊れたフレームの、変換できないチャンネル数） */
const REINIT_FAILED = 'Error reinitializing filters';

/**
 * PCMのバイト数から、長さを求める。
 *
 * @param bytes PCMのファイルの大きさ（バイト）
 * @returns 長さ（ミリ秒。端数は切り捨て）
 */
export const pcmDurationMs = (bytes: number): number => Math.floor(bytes / PCM_BYTES_PER_MS);

/**
 * PCMのファイルから、区切りの範囲を読む（最後の区切りは、ファイルの終わりまで）
 *
 * @param path PCMのファイル
 * @param chunk 読む区切り
 * @returns 区切りのPCM（2バイトに満たない端数は含まない）
 */
export async function readPcmChunk(path: string, chunk: TranscriptChunk): Promise<Buffer> {
  const length = (chunk.endMs - chunk.startMs) * PCM_BYTES_PER_MS;
  const buf = Buffer.alloc(length);
  const handle = await open(path, 'r');
  try {
    const { bytesRead } = await handle.read(buf, 0, length, chunk.startMs * PCM_BYTES_PER_MS);
    // s16leは2バイトで1標本。端数は捨てる
    return buf.subarray(0, bytesRead - (bytesRead % 2));
  } finally {
    await handle.close();
  }
}
