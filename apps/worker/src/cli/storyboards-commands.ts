/**
 * ストーリーボードの一括作成の管理コマンド。すでにある録画（変換済みと、ファイルで残る放送画質）に、ストーリーボードを作る。
 * キューには積まず、このコマンドの中で新しい順に1本ずつ、低い優先度で作る（全録の書き込みと視聴・変換を邪魔しない）。
 * 1本ごとに`--pause`秒待てる。
 *
 * @example
 * ```sh
 * mirune admin storyboards build --kind converted --limit 10 --pause 5
 * ```
 * @see docs/design/storyboard.md §6
 * @module
 */
import { stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { and, desc, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { type Database, programMedia, storages } from '@mirune/shared/db';
import { storyboardMetaPath } from '@mirune/shared/playback';
import { runStoryboard } from '../jobs/storyboard';
import type { Logger } from 'pino';

/** `storyboards build`の実行に使うもの */
export interface StoryboardsBuildContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** ffmpegの実行ファイルのパス */
  ffmpeg: string;
  /** ffprobeの実行ファイルのパス */
  ffprobe: string;
  /** 作業用のディレクトリ（MIRUNE_WORK_DIR） */
  workDir: string;
  /** ログの出力先 */
  log: Logger;
  /** 作る実体を1本に絞るID。nullなら絞らない */
  mediaId: number | null;
  /** 作る実体の種類を絞る。nullなら両方 */
  mediaKind: 'converted' | 'broadcast' | null;
  /** 作る本数の上限。nullなら上限なし */
  limit: number | null;
  /** 1本ごとに待つ秒数。0なら待たない */
  pauseSec: number;
  /** すでにあるものも作り直すか */
  force: boolean;
  /** 作らずに、対象の数と元の大きさだけを出すか */
  dryRun: boolean;
  /** 止めるシグナル（Ctrl-C） */
  signal?: AbortSignal;
}

/**
 * ストーリーボードを作る対象を新しい順に調べる。対象は、変換済み（ready）と、ファイルで残る放送画質（copied、recorded）で、
 * ファイルが保存先（archive）にあるもの。
 *
 * @param ctx - 実行に使うもの（絞り込みの条件を読む）
 * @returns 対象の実体の行
 */
async function candidates(ctx: StoryboardsBuildContext) {
  const wanted = [
    and(eq(programMedia.kind, 'converted'), eq(programMedia.status, 'ready')),
    and(eq(programMedia.kind, 'broadcast'), inArray(programMedia.status, ['copied', 'recorded'])),
  ];
  return ctx.db
    .select({
      id: programMedia.id,
      kind: programMedia.kind,
      path: programMedia.path,
      root: storages.path,
    })
    .from(programMedia)
    .innerJoin(storages, eq(programMedia.storageId, storages.id))
    .where(
      and(
        isNotNull(programMedia.path),
        isNull(programMedia.deletedAt),
        eq(storages.kind, 'archive'),
        or(...wanted),
        ...(ctx.mediaId === null ? [] : [eq(programMedia.id, ctx.mediaId)]),
        ...(ctx.mediaKind === null ? [] : [eq(programMedia.kind, ctx.mediaKind)]),
      ),
    )
    .orderBy(desc(programMedia.id));
}

/**
 * 対象の実体にストーリーボードを1本ずつ作り、結果を出力する。
 *
 * @param ctx - 実行に使うもの
 */
export async function storyboardsBuild(ctx: StoryboardsBuildContext): Promise<void> {
  const rows = await candidates(ctx);
  let target = 0;
  let skipped = 0;
  let built = 0;
  let failed = 0;
  let bytes = 0;
  let elapsedMs = 0;
  const startedAt = Date.now();
  const aborted = () => ctx.signal?.aborted === true;

  for (const row of rows) {
    if (row.path === null) continue;
    if (ctx.limit !== null && target >= ctx.limit) break;
    if (aborted()) break;
    const exists = (await stat(storyboardMetaPath(row.path)).catch(() => null)) !== null;
    if (exists && !ctx.force) {
      skipped += 1;
      continue;
    }
    target += 1;
    if (ctx.dryRun) {
      const size = (await stat(row.path).catch(() => null))?.size ?? 0;
      bytes += size;
      ctx.print(`実体${row.id}（${row.kind}） ${(size / 1e9).toFixed(2)} GB`);
      continue;
    }
    try {
      const result = await runStoryboard(
        {
          ffmpeg: ctx.ffmpeg,
          ffprobe: ctx.ffprobe,
          archiveRoot: row.root,
          workDir: ctx.workDir,
          log: ctx.log,
          ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        },
        { mediaId: row.id, kind: row.kind, path: row.path },
      );
      if (result.outcome === 'done') {
        built += 1;
        bytes += result.bytes;
        elapsedMs += result.elapsedMs;
        ctx.print(
          `実体${row.id}（${row.kind}）：絵${result.tiles}枚 画像${result.sheets}枚 ${(result.bytes / 1e6).toFixed(2)} MB ${(result.elapsedMs / 1000).toFixed(1)}秒`,
        );
      } else {
        failed += 1;
        ctx.print(`実体${row.id}（${row.kind}）：ファイルがない`);
      }
    } catch (error) {
      if (aborted()) break;
      failed += 1;
      ctx.print(
        `実体${row.id}（${row.kind}）：作れなかった（${error instanceof Error ? error.message.split('\n')[0] : String(error)}）`,
      );
    }
    if (ctx.pauseSec > 0) await sleep(ctx.pauseSec * 1000).catch(() => undefined);
  }

  if (ctx.dryRun) {
    ctx.print(
      `対象${target}本（すでにある${skipped}本は除く）、元の大きさの合計 ${(bytes / 1e9).toFixed(2)} GB。作っていない（--dry-run）`,
    );
    return;
  }
  ctx.print(
    `作った${built}本、失敗${failed}本、すでにある${skipped}本。画像と索引の合計 ${(bytes / 1e6).toFixed(1)} MB、ffmpegの時間 ${(elapsedMs / 1000).toFixed(0)}秒、全体 ${((Date.now() - startedAt) / 1000).toFixed(0)}秒`,
  );
}
