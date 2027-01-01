/**
 * ストーリーボード1本の作成。実体の隣に画像と索引を置く。
 *
 * - キュー：`storyboard`（ペイロードは`@mirune/shared/queue`の`storyboardPayloadSchema`）
 * - 積む側：coordinatorの`roles/coordinator/storyboard.ts`。処理するロールは`roles/encoder/storyboard.ts`
 * - 再試行・冪等性：同じ入力なら同じファイルを作り直すので、再試行してよい。実体がないときは再試行しない
 *
 * 作業用のディレクトリで作り、画像を先に、索引を最後に保存先へ移す（索引があれば、画像はそろっている）。
 * DBは見ない・書かない。実体が先に消えていたら、置いたものを片づける。
 *
 * @see docs/design/storyboard.md §3
 * @module
 */
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from 'pino';
import { storyboardMetaPath, storyboardSheetPath } from '@mirune/shared/playback';
import type { StoryboardPayload } from '@mirune/shared/queue';
import { generateStoryboard } from '../adapters/ffmpeg/storyboard';
import {
  PathRejected,
  ensureDir,
  moveFile,
  removeFileInside,
  resolveExistingFileInside,
} from '../adapters/storage';
import { listStoryboardFiles, removeStoryboardFiles } from '../adapters/storyboard-files';
import type { LowPriorityTools } from '../adapters/cm/priority';

/** ストーリーボードの作成に使うもの */
export interface StoryboardJobDeps {
  /** ffmpegのパス */
  ffmpeg: string;
  /** ffprobeのパス */
  ffprobe: string;
  /** 実体の保存先（MIRUNE_ARCHIVE_ROOT）。payloadのpathはこの下でなければならない */
  archiveRoot: string;
  /** 作業用のディレクトリの親（MIRUNE_WORK_DIR） */
  workDir: string;
  /** ログ */
  log: Logger;
  /** 中断のシグナル。workerが止まるときにffmpegを止める */
  signal?: AbortSignal;
  /** 低い優先度で動かすためのコマンドの包み方。なければ包まない */
  priority?: LowPriorityTools;
  /** テストで差し替える。既定は本物 */
  generate?: typeof generateStoryboard;
}

/** ストーリーボードの作成の結果 */
export type StoryboardOutcome =
  | { outcome: 'done'; tiles: number; sheets: number; bytes: number; elapsedMs: number }
  /** 実体がない（消えた、置き場が違う）。再試行しない */
  | { outcome: 'missing' };

/**
 * ストーリーボードを1本作り、実体の隣に置く。
 *
 * 作っている間に実体が消えたときは、置いたものを片づけてmissingを返す。
 * 実体と一緒に消えるのは、実体を消す時点にあったものだけなので、この片づけが要る。
 *
 * @param deps ffmpegのパス、保存先、作業用のディレクトリ、ログなど
 * @param payload 作る対象（mediaId、種類、実体のパス）
 * @returns 作ったタイル・シート・バイトの数と所要時間。実体がなければmissing
 */
export async function runStoryboard(
  deps: StoryboardJobDeps,
  payload: StoryboardPayload,
): Promise<StoryboardOutcome> {
  const log = deps.log.child({ mediaId: payload.mediaId, kind: payload.kind });
  let file: string;
  try {
    file = await resolveExistingFileInside(deps.archiveRoot, payload.path);
  } catch (error) {
    if (!(error instanceof PathRejected)) throw error;
    log.info({ code: error.code }, 'ストーリーボードを作る実体がない');
    return { outcome: 'missing' };
  }

  await ensureDir(deps.workDir);
  const outDir = await mkdtemp(join(deps.workDir, 'storyboard-'));
  try {
    const result = await (deps.generate ?? generateStoryboard)({
      ffmpeg: deps.ffmpeg,
      ffprobe: deps.ffprobe,
      file,
      kind: payload.kind,
      outDir,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      ...(deps.priority === undefined ? {} : { priority: deps.priority }),
    });

    // 前に作ったファイルが残っていれば、先に消す（枚数が変わっても、余りの画像を残さない）
    await removeStoryboardFiles([deps.archiveRoot], file);
    let bytes = 0;
    for (const [n, sheet] of result.sheetFiles.entries()) {
      bytes += (await moveFile(sheet, storyboardSheetPath(file, n))).sizeBytes;
    }
    const metaTmp = join(outDir, 'sb.json');
    await writeFile(metaTmp, JSON.stringify(result.meta));
    bytes += (await moveFile(metaTmp, storyboardMetaPath(file))).sizeBytes;

    // 作っている間に実体が消えていたら、置いたものを片づける（実体と一緒に消えるのは、実体を消す時点にあったものだけ）
    if ((await stat(file).catch(() => null)) === null) {
      for (const orphan of await listStoryboardFiles(file)) {
        await removeFileInside([deps.archiveRoot], orphan).catch(() => 'missing' as const);
      }
      return { outcome: 'missing' };
    }
    log.info(
      { tiles: result.meta.count, sheets: result.meta.sheets, bytes, elapsedMs: result.elapsedMs },
      'ストーリーボードを作った',
    );
    return {
      outcome: 'done',
      tiles: result.meta.count,
      sheets: result.meta.sheets,
      bytes,
      elapsedMs: result.elapsedMs,
    };
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}
