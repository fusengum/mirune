/**
 * 音声の文字起こしの管理コマンド。
 * - run：録画のファイル（実体）を1本起こして、重なりの決まりまで当てた結果を出す（`--dry-run`。DBには書かない）。
 *   速さと変換（NVENC）との同時の動きを確かめるのに使う
 * - status・set・requeue：状況・設定・積み直し。設定と状況はwebの画面でも見られるが、確かめと、画面にない操作のために置く
 *
 * @example
 * ```sh
 * mirune admin transcripts status
 * mirune admin transcripts set --enabled on --genres 0,1,7
 * mirune admin transcripts requeue --failed
 * mirune admin transcripts run 123 --dry-run --asr-url http://localhost:8000
 * ```
 * @see docs/design/transcript-search.md §7.5
 * @see docs/design/transcript-search.md §7.9
 * @see docs/design/transcript-search.md §7.12
 * @module
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Database } from '@mirune/shared/db';
import { eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import {
  programs,
  readTranscriptSettings,
  recordingTranscripts,
  recordings,
  writeSetting,
} from '@mirune/shared/db';
import { TRANSCRIPT_MODEL, normalizeTranscriptGenres } from '@mirune/shared/domain';
import { readAsrStatuses, redisKeys, transcriptBacklogSchema } from '@mirune/shared/queue';

import { extractCaptions } from '../adapters/captions/extract';
import { type AsrClient, AsrError, createAsrClient } from '../adapters/asr/client';
import { transcribeFile } from '../adapters/asr/transcribe';
import { resolveMediaFile } from './captions-commands';

/** 頭から出す行の数 */
export const PREVIEW_LINES = 20;
/** 1行を出すときの長さの上限（端末の幅） */
const PREVIEW_CHARS = 60;

/** `transcripts run`の実行に使うもの */
export interface TranscriptsRunContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** ffmpegの実行ファイルのパス */
  ffmpeg: string;
  /** ffprobeの実行ファイルのパス */
  ffprobe: string;
  /** 起こす実体のID（`program_media.id`） */
  mediaId: number;
  /** asrのURL（MIRUNE_ASR_URLまたは--asr-url） */
  asrUrl: string;
  /** PCMを置く場所。なければ一時のディレクトリ */
  workDir?: string;
  /** 字幕との重なりの決まりを当てない（字幕を取り出さない） */
  noCaptions: boolean;
  /** 試験で差し替える */
  asr?: AsrClient;
}

/**
 * ミリ秒を`分:秒`の形にする。
 *
 * @param ms - ミリ秒。負の値は先頭に`-`を付ける
 * @returns `分:秒.小数1桁`の文字列
 */
function clock(ms: number): string {
  const sign = ms < 0 ? '-' : '';
  const total = Math.abs(ms) / 1000;
  const minutes = Math.floor(total / 60);
  const seconds = (total - minutes * 60).toFixed(1).padStart(4, '0');
  return `${sign}${minutes}:${seconds}`;
}

/**
 * ミリ秒を`○.○秒`の形にする。
 *
 * @param ms - ミリ秒
 * @returns `○.○秒`の文字列
 */
const sec = (ms: number) => `${(ms / 1000).toFixed(1)}秒`;

/**
 * 実体を音声から文字起こしし、行数・所要・頭の行を出力する。DBには書かない。
 *
 * @param ctx - 実行に使うもの
 * @throws asrにつながらない、またはasrが使えないとき
 */
export async function transcriptsRun(ctx: TranscriptsRunContext): Promise<void> {
  const asr = ctx.asr ?? createAsrClient({ baseUrl: ctx.asrUrl });
  let health;
  try {
    health = await asr.health();
  } catch (error) {
    if (error instanceof AsrError) throw new Error(`${error.message}（asrのURL ${ctx.asrUrl}）`);
    throw error;
  }
  ctx.print(
    `asr：${health.device}、${health.model}（${health.computeType}）、状態 ${health.state}`,
  );
  if (health.state !== 'ready') {
    const d = health.download;
    throw new Error(
      health.state === 'downloading' && d !== null
        ? `asrはモデルを取得中（${((d.doneBytes / d.totalBytes) * 100).toFixed(0)}%）。済んでからやり直す`
        : `asrが使えない（${health.error ?? health.state}）${health.detail === undefined ? '' : `：${health.detail}`}`,
    );
  }

  const media = await resolveMediaFile(ctx.db, ctx.mediaId);
  ctx.print(`実体${ctx.mediaId}（${media.kind}、${media.status}）`);

  let captions = null;
  if (!ctx.noCaptions) {
    const extracted = await extractCaptions({ ffmpeg: ctx.ffmpeg, file: media.file });
    captions = {
      originPts: extracted.originPts,
      lines: extracted.lines.map((l) => [l.startMs, l.text] as const),
    };
    ctx.print(`字幕の行 ${extracted.lines.length}（重なりの決まりに使う）`);
  }

  const base = ctx.workDir ?? tmpdir();
  await mkdir(base, { recursive: true });
  const workDir = await mkdtemp(join(base, 'transcripts-dry-run-'));
  try {
    const result = await transcribeFile({
      ffmpeg: ctx.ffmpeg,
      ffprobe: ctx.ffprobe,
      asr,
      file: media.file,
      workDir,
      name: `media-${ctx.mediaId}`,
      captions,
      onChunk: ({ chunk, count, segments, asrMs }) => {
        ctx.print(
          `  区切り${chunk.index + 1}/${count}（${clock(chunk.startMs)}〜${clock(chunk.endMs)}）：区間${segments} 起こし${sec(asrMs)}`,
        );
      },
    });
    const m = result.metrics;
    if (result.outcome === 'none') {
      ctx.print('結果：音声がない');
      return;
    }
    const chars = result.lines.reduce((sum, [, text]) => sum + text.length, 0);
    ctx.print(`結果：行数${result.lines.length} 文字数${chars} 所要${sec(m.elapsedMs)}`);
    ctx.print(
      `音声${sec(m.audioMs)}（区切り${m.chunks}） 音声づくり${sec(m.pcmMs)} 起こし${sec(m.asrMs)}（実時間の${m.audioMs > 0 ? (m.asrMs / m.audioMs).toFixed(3) : '-'}倍） 読み${sec(m.yomiMs)}`,
    );
    ctx.print(
      `区間${m.segments} → 字幕と重なって捨てた${m.dropped}、4文字未満${m.tooShort}${m.capped ? ' 行数の上限で切った' : ''}`,
    );
    ctx.print(`頭の${Math.min(PREVIEW_LINES, result.lines.length)}行（録画の頭からの時刻）`);
    for (const [startMs, text] of result.lines.slice(0, PREVIEW_LINES)) {
      ctx.print(
        `  ${clock(startMs)}  ${text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text}`,
      );
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** `transcripts status`・`set`・`requeue`の実行に使うもの */
export interface TranscriptsContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** なければ、encoderの状況と待ちの数は出さない（REDIS_URLがない） */
  redis?: Pick<Redis, 'scan' | 'get'>;
  /** 突き合わせのシグナル（coordinatorが5分ごとの定期より早く動く）。なければ次の定期を待つ */
  signalReconcile?: () => Promise<void>;
}

/**
 * ミリ秒を`分秒`の形にする。
 *
 * @param ms - ミリ秒
 * @returns `○分○○秒`の文字列
 */
const minutes = (ms: number): string => {
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}分${String(total % 60).padStart(2, '0')}秒`;
};

/**
 * 文字起こしの状況を出力する。読むだけ。
 *
 * @param ctx - 実行に使うもの
 */
export async function transcriptsStatus(ctx: TranscriptsContext): Promise<void> {
  const { db, print } = ctx;
  const settings = await readTranscriptSettings(db);
  print(`文字起こし：${settings.enabled ? 'オン' : 'オフ'}、ジャンル ${settings.genres.join(',')}`);

  if (ctx.redis === undefined) {
    print('文字起こしを受けるencoder：不明（REDIS_URLがない）');
  } else {
    const statuses = await readAsrStatuses(ctx.redis);
    if (statuses.length === 0) print('文字起こしを受けるencoder：なし（鍵がない）');
    for (const { worker, status } of statuses) {
      const now =
        status.current === null
          ? ''
          : ` 起こし中 録画${status.current.recordingId} ${minutes(status.current.doneMs)}/${minutes(status.current.totalMs)}`;
      const blocked = status.blocked === null ? '' : ` 止まっている理由 ${status.blocked}`;
      print(
        `  ${worker}：${status.state} device=${status.device ?? '-'} model=${TRANSCRIPT_MODEL}${now}${blocked}`,
      );
    }
    const raw = await ctx.redis.get(redisKeys.transcriptsBacklog);
    const backlog = raw === null ? null : transcriptBacklogSchema.safeParse(JSON.parse(raw));
    print(
      backlog?.success === true
        ? `待っている録画：${backlog.data.count}（突き合わせのたびに更新）`
        : '待っている録画：不明（まだ数えていない）',
    );
  }

  const counts = await db
    .select({ status: recordingTranscripts.status, count: sql<number>`count(*)::int` })
    .from(recordingTranscripts)
    .groupBy(recordingTranscripts.status);
  const count = (status: string) => counts.find((row) => row.status === status)?.count ?? 0;
  print(
    `録画の状態：待ち ${count('queued')}、済み ${count('done')}、音声なし ${count('none')}、失敗 ${count('failed')}`,
  );
  const partial = await db
    .select({
      recordingId: recordingTranscripts.recordingId,
      progressMs: recordingTranscripts.progressMs,
      durationMs: programs.durationMs,
      name: programs.name,
    })
    .from(recordingTranscripts)
    .innerJoin(recordings, eq(recordings.id, recordingTranscripts.recordingId))
    .innerJoin(programs, eq(programs.id, recordings.programId))
    .where(
      sql`${recordingTranscripts.status} = 'queued' and ${recordingTranscripts.progressMs} > 0`,
    );
  for (const row of partial) {
    print(
      `途中：録画${row.recordingId} ${row.name} ${minutes(row.progressMs)}/${minutes(row.durationMs)}`,
    );
  }
}

/**
 * 文字起こしのオン・オフと、対象のジャンルを書き、突き合わせのシグナルを出す。
 *
 * @param ctx - 実行に使うもの
 * @param command - 変更の内容。nullの項目は変えない
 */
export async function transcriptsSet(
  ctx: TranscriptsContext,
  command: { enabled: boolean | null; genres: number[] | null },
): Promise<void> {
  const { db, print } = ctx;
  if (command.enabled !== null) {
    await writeSetting(db, 'transcripts.enabled', command.enabled);
    print(
      command.enabled
        ? '文字起こしをオンにした。新しい番組から起こす'
        : '文字起こしをオフにした。新しくは起こさない（起こし済みは残る）',
    );
  }
  if (command.genres !== null) {
    const genres = normalizeTranscriptGenres(command.genres);
    await writeSetting(db, 'transcripts.genres', genres);
    print(`対象のジャンルを ${genres.join(',')} にした。外したジャンルの文字起こしは消える`);
  }
  await ctx.signalReconcile?.();
}

/**
 * 手順のバージョンを古いものにして、次の突き合わせで、attemptを進めて積み直す（待ちの4件の決まりに従う）。
 *
 * @param ctx - 実行に使うもの
 * @param command - 対象の録画。`recordingId`がnullなら、失敗した録画すべて
 */
export async function transcriptsRequeue(
  ctx: TranscriptsContext,
  command: { recordingId: number | null },
): Promise<void> {
  const { db, print } = ctx;
  const where =
    command.recordingId === null
      ? eq(recordingTranscripts.status, 'failed')
      : sql`${recordingTranscripts.recordingId} = ${command.recordingId} and ${recordingTranscripts.status} <> 'queued'`;
  const updated = await db
    .update(recordingTranscripts)
    .set({ methodVersion: 0 })
    .where(where)
    .returning({ recordingId: recordingTranscripts.recordingId });
  print(
    updated.length === 0
      ? '起こし直す録画がない（待ち・実行中のものは対象外）'
      : `${updated.length}本を起こし直す。次の突き合わせ（5分以内）で積む`,
  );
  if (updated.length > 0) await ctx.signalReconcile?.();
}
