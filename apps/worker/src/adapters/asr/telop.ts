/**
 * 1本の録画のテロップを読んで、検索に入れる行にする。
 *
 * コマをffmpegから受け、1コマずつasrのOCRに渡し、区切り（20コマ＝番組の60秒）ごとに作業領域のファイルへ書き足し、
 * 最後に番組まるごとをasrの見分けに渡す。呼び出す外部コマンドはffprobe（長さ）で、ffmpegは`./frames`が呼ぶ。
 * DBにも、ジョブにも触らない。進み・止める理由・再試行はジョブが、`onChunk`と`beforeChunk`を通して担う。
 *
 * @see docs/design/transcript-search.md §8.3
 * @module
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { originDiffMs } from '@mirune/shared/domain';
import { readHead } from '../captions/extract';
import { type LowPriorityTools } from '../cm/priority';
import { readFirstVideoPts, readStartLeadSec } from '../playback/ts-time';
import { runChecked } from '../process/run';
import { type AsrClient, type OcrLine, ocrLineSchema } from './client';
import { FRAME_STEP_MS, ahRow, expectedFrames, ocrBody, streamTelopFrames } from './frames';

/** 1区切りのコマの数（番組の60秒） */
export const CHUNK_FRAMES = 20;

/** 作業領域のファイルの1行：1コマぶんのOCRの行 */
const recordSchema = z.object({ i: z.number().int().nonnegative(), lines: z.array(ocrLineSchema) });

/** 区切りの進み。{@link ReadTelopsInput}の`beforeChunk`と`onChunk`に渡す */
export interface TelopChunkInfo {
  /** 区切りの番号（0から） */
  chunk: number;
  /** 区切りの総数 */
  count: number;
  /** この区切りの先頭のコマ（beforeChunk）、または次に読むコマ（onChunk） */
  nextFrame: number;
  /** どこまで読んだか（onChunkのみ。ミリ秒、長さを超えない） */
  doneMs: number;
  /** ファイル全体の長さ（ミリ秒） */
  totalMs: number;
  /** この区切りでOCRが返した行の数（onChunkのみ） */
  lines: number;
  /** この区切りのOCRにかかった時間（ミリ秒。onChunkのみ） */
  ocrMs: number;
}

/** {@link readTelops}の入力 */
export interface ReadTelopsInput {
  /** ffmpegの実行ファイル */
  ffmpeg: string;
  /** ffprobeの実行ファイル */
  ffprobe: string;
  /** asrのクライアント */
  asr: AsrClient;
  /** 読むファイル（保存先の下であることは呼び出し側が確かめる） */
  file: string;
  /** 途中の結果を書き足すファイル（親のディレクトリはなければ作る）。終わっても消さない（呼び出し側が消す） */
  workFile: string;
  /** 再生に使うCM解析の区間。originPtsはその区間の原点（90kHz）。区間は原点からのミリ秒の[開始, 終わり] */
  cm?: { originPts: number; ranges: readonly (readonly [number, number])[] } | null;
  /** 譲ったあとの続き。nextFrameは区切りの先頭のコマ（20の倍数）。作業領域のファイルに足りなければ頭から読み直す */
  resume?: { nextFrame: number };
  /** 1区切りのコマの数。試験で縮める（既定はCHUNK_FRAMES） */
  chunkFrames?: number;
  /** 中断のシグナル */
  signal?: AbortSignal;
  /** 省略するとioniceとniceをPATHから探す */
  priority?: LowPriorityTools;
  /** 区切りを読む前に呼ぶ。投げると中断する（止める理由があるときに譲る） */
  beforeChunk?: (info: TelopChunkInfo) => Promise<void> | void;
  /** 区切りを読み終え、作業領域に書いたあとに呼ぶ */
  onChunk?: (info: TelopChunkInfo) => Promise<void> | void;
}

/** テロップの読み取りにかかった時間と件数 */
export interface TelopMetrics {
  /** 読んだコマの数（再開前のぶんを含む） */
  frames: number;
  /** OCRが返した行の数（再開前のぶんを含む） */
  ocrLines: number;
  /** asrのOCRにかかった時間の合計（ミリ秒。この呼び出しのぶん） */
  ocrMs: number;
  /** asrの見分けにかかった時間（ミリ秒） */
  judgeMs: number;
  /** 全体にかかった時間（ミリ秒） */
  elapsedMs: number;
  /** 続きから読んだコマの番号。頭からなら0 */
  resumedFrom: number;
  /** 続きを頼まれたが、作業領域のファイルが足りず頭から読み直した */
  restarted: boolean;
  /** asrの見分けの数（外した理由ごとなど） */
  judge: Record<string, unknown>;
}

/** {@link readTelops}の結果 */
export interface ReadTelopsResult {
  /** noneは映像のないファイル */
  outcome: 'done' | 'none';
  /** 最初の映像のPTS（90kHz）。linesの原点。noneならnull */
  originPts: number | null;
  /** [originPtsからのミリ秒, 文]。時刻の昇順 */
  lines: [number, string][];
  /** 時間と件数 */
  metrics: TelopMetrics;
}

/**
 * 作業領域のファイルを読む。コマの番号ごと（同じ番号は後のものを採る。譲る前後の書き足しの重なりを吸収する）。
 * 壊れた行は飛ばす
 *
 * @param workFile 作業領域のファイル。なければ空として扱う
 * @returns コマの番号ごとのOCRの行
 */
export async function readTelopWork(workFile: string): Promise<Map<number, OcrLine[]>> {
  const frames = new Map<number, OcrLine[]>();
  const text = await readFile(workFile, 'utf8').catch(() => '');
  for (const row of text.split('\n')) {
    if (row === '') continue;
    try {
      const rec = recordSchema.parse(JSON.parse(row));
      frames.set(rec.i, rec.lines);
    } catch {
      // 書いている途中で止まった行
    }
  }
  return frames;
}

async function probeDurationMs(ffprobe: string, file: string): Promise<number> {
  const result = await runChecked({
    command: ffprobe,
    args: ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', file],
    captureStdout: true,
    timeoutMs: 10 * 60_000,
  });
  const duration = z
    .object({ format: z.object({ duration: z.coerce.number() }) })
    .parse(JSON.parse(result.stdout)).format.duration;
  return Math.round(duration * 1000);
}

/**
 * 1本の録画のテロップを読む。
 *
 * 途中の結果は`workFile`に書き足す。
 *
 * @param input 入力
 * @returns 検索に入れる行と、時間と件数
 * @throws asrやffmpegの失敗、`beforeChunk`が投げた例外（コマの処理中の失敗は、ffmpegを止めてから投げ直す）
 */
export async function readTelops(input: ReadTelopsInput): Promise<ReadTelopsResult> {
  const startedAt = Date.now();
  const metrics: TelopMetrics = {
    frames: 0,
    ocrLines: 0,
    ocrMs: 0,
    judgeMs: 0,
    elapsedMs: 0,
    resumedFrom: 0,
    restarted: false,
    judge: {},
  };
  const head = await readHead(input.file);
  const originPts = readFirstVideoPts(head);
  if (originPts === null) {
    metrics.elapsedMs = Date.now() - startedAt;
    return { outcome: 'none', originPts: null, lines: [], metrics };
  }
  const totalMs = await probeDurationMs(input.ffprobe, input.file);
  const chunkFrames = input.chunkFrames ?? CHUNK_FRAMES;
  const count = Math.max(1, Math.ceil(expectedFrames(totalMs) / chunkFrames));

  // 続き：頭から続けて、頼まれたコマの手前まで作業領域のファイルにあれば使う。なければ頭から
  const asked = input.resume?.nextFrame ?? 0;
  await mkdir(dirname(input.workFile), { recursive: true });
  let resumeFrom = 0;
  if (asked > 0) {
    const kept = await readTelopWork(input.workFile);
    if ([...kept.keys()].filter((i) => i < asked).length === asked) resumeFrom = asked;
    else metrics.restarted = true;
  }
  if (resumeFrom === 0) await writeFile(input.workFile, '');
  metrics.resumedFrom = resumeFrom;

  // 続きの1つ前のコマから流し、前のコマの絵として使う（特徴が頭から読んだときと同じになる）。-ssは音声の頭からの秒
  const base = Math.max(0, resumeFrom - 1);
  const seekSec = base > 0 ? (readStartLeadSec(head) ?? 0) + (base * FRAME_STEP_MS) / 1000 : 0;

  const controller = new AbortController();
  const signal =
    input.signal === undefined
      ? controller.signal
      : AbortSignal.any([input.signal, controller.signal]);
  // 閉じた関数から書き換えるので、letでなく入れ物に持つ（型の絞り込みが古くならないように）
  const state = {
    failed: false,
    failure: null as unknown,
    cur: null as Buffer | null,
    curIndex: base,
    prevAh: null as Buffer | null,
  };
  const fail = (error: unknown) => {
    if (!state.failed) {
      state.failed = true;
      state.failure = error;
    }
    controller.abort();
  };

  let chunkRecs: string[] = [];
  let chunkLines = 0;
  let chunkOcrMs = 0;
  const handle = async (
    frame: Buffer,
    index: number,
    prev: Buffer | null,
    next: Buffer | null,
    last: boolean,
  ): Promise<void> => {
    const chunk = Math.floor(index / chunkFrames);
    const info = (): TelopChunkInfo => ({
      chunk,
      count,
      nextFrame: index + 1,
      doneMs: Math.min((index + 1) * FRAME_STEP_MS, totalMs),
      totalMs,
      lines: chunkLines,
      ocrMs: chunkOcrMs,
    });
    if (index % chunkFrames === 0) {
      await input.beforeChunk?.({ ...info(), nextFrame: index, doneMs: 0, lines: 0, ocrMs: 0 });
    }
    const { lines, elapsedMs } = await input.asr.ocr(
      ocrBody(frame, prev, next),
      { prev: prev !== null, next: next !== null },
      signal,
    );
    chunkRecs.push(`${JSON.stringify({ i: index, lines })}\n`);
    chunkLines += lines.length;
    chunkOcrMs += elapsedMs;
    metrics.ocrMs += elapsedMs;
    if (index % chunkFrames === chunkFrames - 1 || last) {
      await appendFile(input.workFile, chunkRecs.join(''));
      const done = info();
      chunkRecs = [];
      chunkLines = 0;
      chunkOcrMs = 0;
      await input.onChunk?.(done);
    }
  };

  // 1コマの処理は、次のコマを読んでいる間に進める（1つずつ順に。前のコマの絵と次のコマの絵が要るので、1枚遅れて渡す）
  let inflight: Promise<void> = Promise.resolve();
  try {
    await streamTelopFrames({
      ffmpeg: input.ffmpeg,
      file: input.file,
      seekSec,
      signal,
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      onFrame: async (frame) => {
        await inflight;
        if (state.failed) throw state.failure;
        if (state.cur !== null) {
          if (state.curIndex >= resumeFrom) {
            inflight = handle(state.cur, state.curIndex, state.prevAh, ahRow(frame), false).catch(
              fail,
            );
          }
          state.prevAh = Buffer.from(ahRow(state.cur));
          state.curIndex += 1;
        }
        state.cur = frame;
      },
    });
  } catch (error) {
    await inflight;
    throw state.failed ? state.failure : error;
  }
  await inflight;
  if (state.failed) throw state.failure;
  if (state.cur !== null && state.curIndex >= resumeFrom) {
    await handle(state.cur, state.curIndex, state.prevAh, null, true);
  }
  metrics.frames = state.cur === null ? 0 : state.curIndex + 1;

  const work = await readTelopWork(input.workFile);
  const lines = [...work].flatMap(([i, ocr]) =>
    i < metrics.frames ? ocr.map((l) => ({ i, ...l })) : [],
  );
  metrics.ocrLines = lines.length;
  if (metrics.frames === 0) {
    metrics.elapsedMs = Date.now() - startedAt;
    return { outcome: 'done', originPts, lines: [], metrics };
  }
  // CMの区間は、行の時刻と同じ原点（最初の映像のPTS）のミリ秒にそろえる
  const cmInput = input.cm ?? null;
  const shift = cmInput === null ? 0 : originDiffMs(originPts, cmInput.originPts);
  const cm = cmInput?.ranges.map(
    ([a, b]) => [Math.max(0, a + shift), Math.max(0, b + shift)] as const,
  );
  const judgeStartedAt = Date.now();
  const judged = await input.asr.judgeTelops(
    { frames: metrics.frames, lines, ...(cm === undefined ? {} : { cm }) },
    input.signal,
  );
  metrics.judgeMs = Date.now() - judgeStartedAt;
  metrics.judge = judged.metrics;
  metrics.elapsedMs = Date.now() - startedAt;
  return {
    outcome: 'done',
    originPts,
    lines: judged.lines.map(([ms, text]): [number, string] => [ms, text]),
    metrics,
  };
}
