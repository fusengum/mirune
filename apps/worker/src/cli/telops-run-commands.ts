/**
 * テロップの読み取りの確かめのコマンド。録画のファイル（実体）を1本読んで、行と時間を出す。DBには書かない。
 * 速さとVRAMを確かめるのに使う（読んでいる間に`nvidia-smi`を見る）。asrのHTTP APIとffmpegを呼ぶ。
 *
 * @example
 * ```sh
 * mirune admin telops run 123 --dry-run --asr-url http://localhost:8000 --dump telops.json
 * ```
 * @see docs/design/transcript-search.md §8.9
 * @module
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Database } from '@mirune/shared/db';
import { type AsrClient, AsrError, createAsrClient } from '../adapters/asr/client';
import { readTelopWork, readTelops } from '../adapters/asr/telop';
import { resolveMediaFile } from './captions-commands';

/** 頭から出す行の数 */
export const PREVIEW_LINES = 30;
/** 1行を出すときの長さの上限（端末の幅） */
const PREVIEW_CHARS = 60;

/** `telops run`の実行に使うもの */
export interface TelopsRunContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** ffmpegの実行ファイルのパス */
  ffmpeg: string;
  /** ffprobeの実行ファイルのパス */
  ffprobe: string;
  /** 読む実体のID（`program_media.id`） */
  mediaId: number;
  /** asrのURL（MIRUNE_ASR_URLまたは--asr-url） */
  asrUrl: string;
  /** 途中の結果を置く場所。なければ一時のディレクトリ */
  workDir?: string;
  /** 読んだ行と見分けの結果をJSONで書き出すファイル（本番の特徴での確かめ直しに使う） */
  dump?: string;
  /** 試験で差し替える */
  asr?: AsrClient;
}

/**
 * ミリ秒を`分:秒`の形にする。
 *
 * @param ms - ミリ秒
 * @returns `分:秒.小数1桁`の文字列
 */
function clock(ms: number): string {
  const total = ms / 1000;
  const minutes = Math.floor(total / 60);
  const seconds = (total - minutes * 60).toFixed(1).padStart(4, '0');
  return `${minutes}:${seconds}`;
}

/**
 * ミリ秒を`○.○秒`の形にする。
 *
 * @param ms - ミリ秒
 * @returns `○.○秒`の文字列
 */
const sec = (ms: number) => `${(ms / 1000).toFixed(1)}秒`;

/**
 * 実体のテロップを読み、行数・所要・頭の行を出力する。
 *
 * @param ctx - 実行に使うもの
 * @throws asrにつながらない、またはasrがテロップの読み取りに対応していない・OCRが使えないとき
 */
export async function telopsRun(ctx: TelopsRunContext): Promise<void> {
  const asr = ctx.asr ?? createAsrClient({ baseUrl: ctx.asrUrl });
  let health;
  try {
    health = await asr.health();
  } catch (error) {
    if (error instanceof AsrError) throw new Error(`${error.message}（asrのURL ${ctx.asrUrl}）`);
    throw error;
  }
  const ocr = health.ocr;
  if (ocr === undefined)
    throw new Error('asrがテロップの読み取りに対応していない（asrを更新する）');
  ctx.print(
    `asr：OCR ${ocr.provider}、状態 ${ocr.state}、読み込み済み ${ocr.loaded ? 'はい' : 'いいえ'}`,
  );
  if (ocr.state !== 'ready') {
    throw new Error(
      `asrのOCRが使えない（${ocr.error ?? ocr.state}）${ocr.detail === undefined ? '' : `：${ocr.detail}`}`,
    );
  }

  const media = await resolveMediaFile(ctx.db, ctx.mediaId);
  ctx.print(`実体${ctx.mediaId}（${media.kind}、${media.status}）`);

  const base = ctx.workDir ?? tmpdir();
  await mkdir(base, { recursive: true });
  const workDir = await mkdtemp(join(base, 'telops-dry-run-'));
  const workFile = join(workDir, 'telop.jsonl');
  try {
    const result = await readTelops({
      ffmpeg: ctx.ffmpeg,
      ffprobe: ctx.ffprobe,
      asr,
      file: media.file,
      workFile,
      onChunk: (info) => {
        ctx.print(
          `  区切り${info.chunk + 1}/${info.count}（〜${clock(info.doneMs)}/${clock(info.totalMs)}）：行${info.lines} OCR${sec(info.ocrMs)}`,
        );
      },
    });
    const m = result.metrics;
    if (result.outcome === 'none') {
      ctx.print('結果：映像がない');
      return;
    }
    ctx.print(`結果：行数${result.lines.length} 所要${sec(m.elapsedMs)}`);
    ctx.print(
      `コマ${m.frames}（3秒おき） OCRの行${m.ocrLines} OCR${sec(m.ocrMs)} 見分け${sec(m.judgeMs)} コマの取り出しなど${sec(m.elapsedMs - m.ocrMs - m.judgeMs)}`,
    );
    ctx.print(`見分けの数：${JSON.stringify(m.judge)}`);
    ctx.print(`頭の${Math.min(PREVIEW_LINES, result.lines.length)}行（録画の頭からの時刻）`);
    for (const [startMs, text] of result.lines.slice(0, PREVIEW_LINES)) {
      ctx.print(
        `  ${clock(startMs)}  ${text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text}`,
      );
    }
    if (ctx.dump !== undefined) {
      const frames = [...(await readTelopWork(workFile))].map(([i, lines]) => ({ i, lines }));
      await writeFile(ctx.dump, JSON.stringify({ ...result, frames }));
      ctx.print(`書き出した：${ctx.dump}`);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
