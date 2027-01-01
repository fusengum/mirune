/**
 * 録画のファイルから字幕だけを取り出して、時刻つきの行にする。
 *
 * ffmpegは字幕のPESだけをMPEG-TSにして標準出力へ流す（作業領域にファイルを作らない）。
 * 呼び出す外部コマンドはffmpegで、呼び出しはここに閉じ込める。
 *
 * @see docs/design/caption-search.md §2.3
 * @module
 */
import { open } from 'node:fs/promises';
import { CaptionTsParser, type CaptionUnit } from '@mirune/shared/playback';
import { lowPriority, findLowPriorityTools, type LowPriorityTools } from '../cm/priority';
import { readProgramMap } from '../playback/pmt';
import { PTS_HZ, ptsDiffSec, readFirstVideoPts } from '../playback/ts-time';
import { runChecked } from '../process/run';
import { type CaptionText, type CaptionTextStats, captionTexts } from './caption-text';

/** 1録画の行数の上限（超えたら切る） */
export const MAX_LINES = 30_000;
/** PAT・PMTと最初の映像PTSを読むために先頭から読む大きさ */
const HEAD_BYTES = 4 * 1024 * 1024;

/** 時刻つきの字幕の1行 */
export interface CaptionLine {
  /** 録画の頭（最初の映像PTS）からの時刻（ミリ秒） */
  startMs: number;
  /** 字幕の文 */
  text: string;
}

/** {@link extractCaptions}の結果 */
export interface CaptionExtraction {
  /** noneは字幕のESがない録画 */
  outcome: 'done' | 'none';
  /** 最初の映像のPTS（90kHz）。startMsの原点 */
  originPts: number;
  /** 時刻の昇順の字幕の行 */
  lines: CaptionLine[];
  /** 字幕の数と時間 */
  metrics: CaptionTextStats & {
    /** ffmpegが流した字幕のTSの大きさ（バイト） */
    captionBytes: number;
    /** 字幕の単位（管理データを含む）の数 */
    units: number;
    /** 行数の上限で切ったか */
    capped: boolean;
    /** 全体にかかった時間（ミリ秒） */
    elapsedMs: number;
  };
}

/** {@link extractCaptions}の入力 */
export interface ExtractInput {
  /** ffmpegの実行ファイル */
  ffmpeg: string;
  /** 読むファイル（保存先の下であることは呼び出し側が確かめる） */
  file: string;
  /** 中断のシグナル */
  signal?: AbortSignal;
  /** 省略するとioniceとniceをPATHから探す（見つからなければ付けない） */
  priority?: LowPriorityTools;
}

/**
 * 字幕だけをMPEG-TSにして標準出力へ流すffmpegの引数を作る（再生のcaptionOutputArgsに`-copyts`を足した形）
 *
 * @param file 入力の録画ファイル
 * @returns ffmpegの引数
 */
export function captionExtractArgs(file: string): string[] {
  return [
    ...['-v', 'error', '-nostdin', '-copyts', '-i', file],
    ...['-map', '0:s:0', '-c:s', 'copy'],
    ...['-f', 'mpegts', '-mpegts_copyts', '1', '-muxdelay', '0', '-muxpreload', '0', 'pipe:1'],
  ];
}

/**
 * 字幕文のPTS（秒）を、録画の頭（最初の映像PTS。90kHz）からの時刻（ミリ秒）にする。33ビットの折り返しをまたいでもよい
 *
 * @param texts 字幕文
 * @param originPts 録画の頭の映像PTS（90kHz）
 * @returns 時刻つきの行
 */
export function toCaptionLines(texts: readonly CaptionText[], originPts: number): CaptionLine[] {
  return texts.map((t) => ({
    startMs: Math.round(ptsDiffSec(Math.round(t.pts * PTS_HZ), originPts) * 1000),
    text: t.text,
  }));
}

/**
 * ファイルの先頭を読む（PAT・PMTと最初の映像PTSを読むため）。
 *
 * @param file 読むファイル
 * @returns 先頭の4MiB（短いファイルは全体）
 */
export async function readHead(file: string): Promise<Uint8Array> {
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * 録画から字幕を取り出す。字幕のESがなければ`outcome`が`none`。
 *
 * @param input 入力
 * @returns 字幕の行と、数と時間
 * @throws 先頭から映像のPTSやPAT・PMTを読めないとき。ffmpegの失敗もそのまま投げる
 */
export async function extractCaptions(input: ExtractInput): Promise<CaptionExtraction> {
  const startedAt = Date.now();
  const head = await readHead(input.file);
  const originPts = readFirstVideoPts(head);
  if (originPts === null) throw new Error('先頭から映像のPTSを読めない');
  const emptyMetrics = {
    statements: 0,
    groupB: 0,
    failed: 0,
    empty: 0,
    merged: 0,
    truncated: 0,
    rubyRegions: 0,
    captionBytes: 0,
    units: 0,
    capped: false,
    elapsedMs: 0,
  };
  const map = readProgramMap(head);
  if (map === null) throw new Error('先頭からPAT・PMTを読めない');
  if (map.captions.length === 0) {
    return {
      outcome: 'none',
      originPts,
      lines: [],
      metrics: { ...emptyMetrics, elapsedMs: Date.now() - startedAt },
    };
  }

  const parser = new CaptionTsParser();
  const units: CaptionUnit[] = [];
  let captionBytes = 0;
  const wrapped = lowPriority(
    input.priority ?? findLowPriorityTools(),
    input.ffmpeg,
    captionExtractArgs(input.file),
  );
  await runChecked({
    command: wrapped.command,
    args: wrapped.args,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    onStdout: (chunk) => {
      captionBytes += chunk.length;
      units.push(...parser.push(chunk));
    },
  });
  units.push(...parser.flush());

  const { lines: texts, stats } = captionTexts(units);
  const capped = texts.length > MAX_LINES;
  const lines = toCaptionLines(texts.slice(0, MAX_LINES), originPts);
  return {
    outcome: 'done',
    originPts,
    lines,
    metrics: {
      ...stats,
      captionBytes,
      units: units.length,
      capped,
      elapsedMs: Date.now() - startedAt,
    },
  };
}
