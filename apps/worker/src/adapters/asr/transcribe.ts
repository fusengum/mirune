/**
 * 1本の録画を起こして、検索に入れる行にする。
 *
 * PCMの作成（ffmpeg）と区切りごとの起こし（asr）、字幕との重なりの除外を行う。DBにも、ジョブにも触らない。
 * 進み・止める理由・再試行はジョブが、`onChunk`と`beforeChunk`を通して担う。
 *
 * @see docs/design/transcript-search.md §7.3
 * @module
 */
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ChunkSegment,
  audioStartOffsetMs,
  dropCaptionOverlaps,
  originDiffMs,
  pickChunkSegments,
  planTranscriptChunks,
  type TranscriptChunk,
} from '@mirune/shared/domain';
import { readHead } from '../captions/extract';
import { type LowPriorityTools } from '../cm/priority';
import { readFirstVideoPts } from '../playback/ts-time';
import {
  PCM_BYTES_PER_MS,
  extractPcm,
  pcmDurationMs,
  probeAudioStartPts,
  readPcmChunk,
} from './audio';
import { type AsrClient } from './client';

/** 1行の長さの上限（文字数）。字幕と同じ */
export const MAX_LINE_CHARS = 500;
/** 1録画の行数の上限。字幕と同じ */
export const MAX_LINES = 30_000;

/** {@link transcribeFile}の入力 */
export interface TranscribeInput {
  /** ffmpegの実行ファイル */
  ffmpeg: string;
  /** ffprobeの実行ファイル */
  ffprobe: string;
  /** asrのクライアント */
  asr: AsrClient;
  /** 読むファイル（保存先の下であることは呼び出し側が確かめる） */
  file: string;
  /** PCMを置くディレクトリ（作業領域。SSD） */
  workDir: string;
  /** PCMのファイル名の元（recordingIdとattemptなど） */
  name: string;
  /** 重なりの決まりに使う字幕。originPtsは字幕の原点、linesは[原点からのミリ秒, 文]。なければnull */
  captions: { originPts: number; lines: readonly (readonly [number, string])[] } | null;
  /** 中断のシグナル */
  signal?: AbortSignal;
  /** 省略するとioniceとniceをPATHから探す */
  priority?: LowPriorityTools;
  /** 区切りを起こす前に呼ぶ。投げると中断する（止める理由があるときに譲る）。audioMsはPCM全体の長さ（ミリ秒） */
  beforeChunk?: (chunk: TranscriptChunk, count: number, audioMs: number) => Promise<void> | void;
  /** 譲ったあとの続き。nextChunk以降だけ起こし、segmentsは済んだ区切りが受け持った区間 */
  resume?: { nextChunk: number; segments: readonly ChunkSegment[]; asrMs: number };
  /** 作業領域にPCMが残っていれば、作り直さずに使う（途中のものは残らない。audio.tsのextractPcm） */
  reusePcm?: boolean;
  /** 区切りを起こし終えるたびに呼ぶ */
  onChunk?: (info: {
    chunk: TranscriptChunk;
    count: number;
    /** 受け持ちを分けたあとの区間の数 */
    segments: number;
    asrMs: number;
    /** この区切りが受け持った区間（PCMの頭からの時刻） */
    picked: readonly ChunkSegment[];
    audioMs: number;
  }) => Promise<void> | void;
  /** PCMを消さずに残す（確かめ用） */
  keepPcm?: boolean;
}

/** 起こしにかかった時間と件数 */
export interface TranscribeMetrics {
  /** PCM全体の長さ（ミリ秒） */
  audioMs: number;
  /** 区切りの数 */
  chunks: number;
  /** 受け持ちを分けたあとの区間の数（重なりの決まりの前） */
  segments: number;
  /** 字幕と重なって捨てた区間の数 */
  dropped: number;
  /** 4文字未満で入れなかった区間の数 */
  tooShort: number;
  /** 行の数が上限で切れたか */
  capped: boolean;
  /** PCMを作るのにかかった時間（ミリ秒） */
  pcmMs: number;
  /** asrの起こしにかかった時間の合計（ミリ秒） */
  asrMs: number;
  /** 読みの呼び出しにかかった時間（ミリ秒） */
  yomiMs: number;
  /** 全体にかかった時間（ミリ秒） */
  elapsedMs: number;
}

/** {@link transcribeFile}の結果 */
export interface TranscribeResult {
  /** noneは音声のESがない録画 */
  outcome: 'done' | 'none';
  /** 最初の映像のPTS（90kHz）。linesの原点 */
  originPts: number;
  /** 第1音声の最初のPTS（90kHz）。noneならnull */
  audioStartPts: number | null;
  /** [originPtsからのミリ秒, 文]。時刻の昇順 */
  lines: [number, string][];
  /** 時間と件数 */
  metrics: TranscribeMetrics;
}

/**
 * 1本の録画を起こす。
 *
 * 作業領域のPCMは、`keepPcm`がなければ終わりに消す。
 *
 * @param input 入力
 * @returns 検索に入れる行と、時間と件数
 * @throws 先頭から映像のPTSを読めないとき。asrやffmpegの失敗、`beforeChunk`が投げた例外もそのまま投げる
 */
export async function transcribeFile(input: TranscribeInput): Promise<TranscribeResult> {
  const startedAt = Date.now();
  const metrics: TranscribeMetrics = {
    audioMs: 0,
    chunks: 0,
    segments: 0,
    dropped: 0,
    tooShort: 0,
    capped: false,
    pcmMs: 0,
    asrMs: 0,
    yomiMs: 0,
    elapsedMs: 0,
  };
  const originPts = readFirstVideoPts(await readHead(input.file));
  if (originPts === null) throw new Error('先頭から映像のPTSを読めない');
  const audioStartPts = await probeAudioStartPts(input.ffprobe, input.file);
  if (audioStartPts === null) {
    metrics.elapsedMs = Date.now() - startedAt;
    return { outcome: 'none', originPts, audioStartPts: null, lines: [], metrics };
  }

  const pcm = join(input.workDir, `${input.name}.pcm`);
  try {
    const pcmStartedAt = Date.now();
    const kept =
      input.reusePcm === true
        ? await stat(pcm).then(
            (info) => info.size,
            () => null,
          )
        : null;
    metrics.audioMs =
      kept !== null
        ? pcmDurationMs(kept)
        : await extractPcm({
            ffmpeg: input.ffmpeg,
            file: input.file,
            out: pcm,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            ...(input.priority === undefined ? {} : { priority: input.priority }),
          });
    metrics.pcmMs = Date.now() - pcmStartedAt;

    const chunks = planTranscriptChunks(metrics.audioMs);
    metrics.chunks = chunks.length;
    // 区切りの数が前と違えば（別の音声）、進みは使わない
    const resume =
      input.resume !== undefined && input.resume.nextChunk <= chunks.length ? input.resume : null;
    const picked: ChunkSegment[] = [...(resume?.segments ?? [])];
    metrics.asrMs = resume?.asrMs ?? 0;
    for (const chunk of chunks) {
      if (resume !== null && chunk.index < resume.nextChunk) continue;
      await input.beforeChunk?.(chunk, chunks.length, metrics.audioMs);
      const audio = await readPcmChunk(pcm, chunk);
      // 短すぎて標本が1つもない端は飛ばす
      if (audio.length < 2 * PCM_BYTES_PER_MS) continue;
      const { segments, elapsedMs } = await input.asr.transcribe(audio, input.signal);
      const mine = pickChunkSegments(chunk, segments, chunks.length);
      picked.push(...mine);
      metrics.asrMs += elapsedMs;
      await input.onChunk?.({
        chunk,
        count: chunks.length,
        segments: mine.length,
        asrMs: elapsedMs,
        picked: mine,
        audioMs: metrics.audioMs,
      });
    }
    metrics.segments = picked.length;

    // 重なりの決まり。読みは、字幕の文と起こした区間をまとめてasrに頼む
    const captionLines = input.captions?.lines ?? [];
    const yomiStartedAt = Date.now();
    const yomi = await input.asr.yomi(
      [...captionLines.map(([, text]) => text), ...picked.map((s) => s.text)],
      input.signal,
    );
    metrics.yomiMs = Date.now() - yomiStartedAt;
    const captionYomi = yomi.slice(0, captionLines.length);
    const overlap = dropCaptionOverlaps(
      picked.map((s, i) => ({ ...s, yomi: yomi[captionLines.length + i] ?? '' })),
      captionLines.map(([startMs], i) => ({ startMs, yomi: captionYomi[i] ?? '' })),
      input.captions === null ? 0 : originDiffMs(input.captions.originPts, audioStartPts),
    );
    metrics.dropped = overlap.dropped;
    metrics.tooShort = overlap.tooShort;

    const offset = audioStartOffsetMs(audioStartPts, originPts);
    const lines = overlap.kept
      .map((s): [number, string] => [
        // 録画の頭より前になった時刻（音声が映像より早い）は0にそろえる。行は捨てない
        Math.max(0, Math.round(s.startMs + offset)),
        s.text.slice(0, MAX_LINE_CHARS),
      ])
      .sort((a, b) => a[0] - b[0]);
    metrics.capped = lines.length > MAX_LINES;
    metrics.elapsedMs = Date.now() - startedAt;
    return {
      outcome: 'done',
      originPts,
      audioStartPts,
      lines: lines.slice(0, MAX_LINES),
      metrics,
    };
  } finally {
    await rm(`${pcm}.part`, { force: true });
    if (input.keepPcm !== true) await rm(pcm, { force: true });
  }
}
