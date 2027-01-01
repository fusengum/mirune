/**
 * 字幕検索の管理コマンド。録画のファイル（実体）から字幕を取り出して、行数・所要・頭の行を出す。確かめ用で、DBには書かない。
 *
 * @example
 * ```sh
 * mirune admin captions extract 123 --dry-run
 * ```
 * @see docs/design/caption-search.md §10
 * @module
 */
import { eq } from 'drizzle-orm';
import { type Database, programMedia, storages } from '@mirune/shared/db';
import { extractCaptions } from '../adapters/captions/extract';
import { resolveExistingFileInside } from '../adapters/storage';

/** 頭から出す行の数 */
export const PREVIEW_LINES = 20;
/** 1行を出すときの長さの上限（端末の幅） */
const PREVIEW_CHARS = 60;

/** `captions extract`の実行に使うもの */
export interface CaptionsExtractContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** ffmpegの実行ファイルのパス */
  ffmpeg: string;
  /** 字幕を取り出す実体のID（`program_media.id`） */
  mediaId: number;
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
 * 実体のID（program_media）から、読むファイルのパスを決める。
 *
 * @param db - DB接続
 * @param mediaId - 実体のID（`program_media.id`）
 * @returns ファイルの絶対パスと、実体の種類・状態
 * @throws 実体がない、またはファイルを持たない実体のとき
 */
export async function resolveMediaFile(
  db: Database,
  mediaId: number,
): Promise<{ file: string; kind: string; status: string }> {
  const [media] = await db
    .select({
      kind: programMedia.kind,
      status: programMedia.status,
      path: programMedia.path,
      storageRoot: storages.path,
    })
    .from(programMedia)
    .leftJoin(storages, eq(programMedia.storageId, storages.id))
    .where(eq(programMedia.id, mediaId));
  if (media === undefined) throw new Error(`実体${mediaId}がない`);
  if (media.path === null || media.storageRoot === null) {
    throw new Error(`実体${mediaId}はファイルを持っていない（${media.kind}、${media.status}）`);
  }
  const file = await resolveExistingFileInside(media.storageRoot, media.path);
  return { file, kind: media.kind, status: media.status };
}

/**
 * 実体から字幕を取り出し、結果を出力する。
 *
 * @param ctx - 実行に使うもの
 */
export async function captionsExtract(ctx: CaptionsExtractContext): Promise<void> {
  const media = await resolveMediaFile(ctx.db, ctx.mediaId);
  const { file } = media;
  const result = await extractCaptions({ ffmpeg: ctx.ffmpeg, file });
  const m = result.metrics;
  const chars = result.lines.reduce((sum, line) => sum + line.text.length, 0);
  ctx.print(`実体${ctx.mediaId}（${media.kind}、${media.status}）`);
  ctx.print(
    `結果：${result.outcome === 'none' ? '字幕なし' : '取り出した'} 行数${result.lines.length} 文字数${chars} 所要${(m.elapsedMs / 1000).toFixed(1)}秒`,
  );
  ctx.print(
    `字幕文${m.statements}（組B ${m.groupB}、空${m.empty}、送り直し${m.merged}、読めない${m.failed}、ルビの領域${m.rubyRegions}、切った${m.truncated}） 字幕のTS ${m.captionBytes}バイト${m.capped ? ' 行数の上限で切った' : ''}`,
  );
  ctx.print(`頭の${Math.min(PREVIEW_LINES, result.lines.length)}行（録画の頭からの時刻）`);
  for (const line of result.lines.slice(0, PREVIEW_LINES)) {
    const text =
      line.text.length > PREVIEW_CHARS ? `${line.text.slice(0, PREVIEW_CHARS)}…` : line.text;
    ctx.print(`  ${clock(line.startMs)}  ${text}`);
  }
}
