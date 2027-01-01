/**
 * 変換の元の読み取り：元の場所の解決、コピー済みの作業領域の再利用の判定、暗号を解き直した録画との置き換え。
 *
 * 変換のジョブ（`convert-stages.ts`）が呼ぶ。ファイルシステムを読み、保存先のマーカーを確かめる。外部コマンドは呼び出さない。
 * 元の場所が不正・存在しないなど、再試行しても同じ結果になる失敗は`UnrecoverableError`、
 * 条件が整うまで待つものは{@link RetryLater}で投げる。
 *
 * @see docs/design/skeleton.md §4.3
 * @module
 */
import { chmod, copyFile, link, readFile, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import { STORAGE_MARKER_RETRY_MS, type StorageMarkerGuard } from '../adapters/storage-marker';
import {
  type ConvertFileSource,
  type ConvertPayload,
  type ConvertRingSource,
  fileSourceOf,
  ringSourceOf,
  timeshiftSourceOf,
} from '@mirune/shared/queue';
import {
  SCRAMBLED_BACKUP_SUFFIX,
  STORAGE_MARKER_LABELS,
  type StorageMarkerKind,
} from '@mirune/shared/domain';
import { PathRejected, resolveExistingFileInside, resolveInside } from '../adapters/storage';
import { type RingLocation, locateRecord } from '../adapters/playback/ring';

/** コピー（src.ts）が最後まで済んだことを示すマーカーのファイル。作業領域の中に置き、片づけでsrc.tsと一緒に消える */
export const EXTRACTED_MARKER = 'extracted.json';

/** マーカーの中身。どの元（記録、またはファイル）の、どの大きさでコピーしたか */
export interface ExtractedMarker {
  /** 変換の元のキー（{@link sourceKeyOf}の値） */
  source: string;
  /** コピーした大きさ（バイト） */
  size: number;
}

/**
 * 変換の元のキー（マーカーの照合に使う）。
 *
 * @param payload 変換のペイロード
 * @returns 全録の記録は`<recorder>/<recordId>`、ファイルは`file:<保存先の番号>/<相対パス>`、
 *   全録から外した局のリングは`ring:<記録の番号>@<ts-fileのパス>`
 * @throws {UnrecoverableError} 変換の元がペイロードにないとき
 * @example
 * sourceKeyOf(payload) // 'mirakc-a/123'、'file:2/2026/foo.ts'、'ring:45@/ring/a.ts'
 */
export function sourceKeyOf(payload: ConvertPayload): string {
  const timeshift = timeshiftSourceOf(payload);
  if (timeshift !== null) return `${timeshift.recorder}/${timeshift.recordId}`;
  const file = fileSourceOf(payload);
  if (file !== null) return `file:${file.storageId}/${file.relPath}`;
  const ring = ringSourceOf(payload);
  if (ring !== null) return `ring:${ring.recordId}@${ring.tsFile}`;
  throw new UnrecoverableError('変換の元がない（recorder・recordIdもsourceもない）');
}

/**
 * 前の試行がコピーを終えていて、そのまま使えるか。次のすべてが満たされるとき（コピーを省く）：
 * マーカーがある（途中で途切れたコピーにはマーカーがない）、マーカーの元が今回と同じ（別の記録に変わっていない）、
 * マーカーの大きさとsrc.tsの大きさと今の元の大きさがすべて一致する。読めない・食い違うなら使わない（コピーし直す）。
 *
 * @param workDir 作業領域（マーカーを置くディレクトリ）
 * @param src コピー済みのsrc.tsのパス
 * @param payload 変換のペイロード
 * @param recordSize 今の元の大きさ（バイト）
 * @returns コピーを省けるならtrue
 */
export async function canReuseSource(
  workDir: string,
  src: string,
  payload: ConvertPayload,
  recordSize: number,
): Promise<boolean> {
  try {
    const marker = JSON.parse(
      await readFile(join(workDir, EXTRACTED_MARKER), 'utf8'),
    ) as Partial<ExtractedMarker>;
    if (marker.source !== sourceKeyOf(payload) || marker.size !== recordSize) return false;
    return (await stat(src)).size === recordSize;
  } catch {
    return false;
  }
}

/** 変換の元の大きさと始まり。全録の記録はrecords API、ファイルはstatで得る */
export interface SourceInfo {
  /** 元の大きさ（バイト） */
  size: number;
  /** 記録の始まり（UNIXミリ秒）。ファイルでは分からないので0 */
  startTime: number;
}

/**
 * 予約で録ったDRのファイルの場所。保存先がMIRUNE_ARCHIVE_ROOTの下で、相対パスが保存先の中であることを確かめる
 * （不正なペイロードで別の場所を読まない）。
 *
 * @param archiveRoot MIRUNE_ARCHIVE_ROOT
 * @param source 変換の元（ファイル）
 * @returns ファイルの絶対パス
 * @throws {UnrecoverableError} 保存先がMIRUNE_ARCHIVE_ROOTの外のとき
 */
export function fileSourcePath(archiveRoot: string, source: ConvertFileSource): string {
  const root = resolve(archiveRoot);
  const storage = resolve(source.storagePath);
  if (storage !== root && !storage.startsWith(`${root}/`)) {
    throw new UnrecoverableError(
      `変換の元の保存先 ${source.storagePath} がMIRUNE_ARCHIVE_ROOT（${root}）の外にある`,
    );
  }
  return resolveInside(storage, source.relPath);
}

/**
 * 全録から外した局のリングの場所。ts-fileとdata-fileがMIRUNE_RING_ROOTの下にあり、data-fileに記録があることを確かめる。
 * リングがこのマシンにない（ルートの外、ファイルがない）、記録がdata-fileにない（リングごと削除された）ときは、
 * もう読めないので失敗にする（再試行しない。外した局のリングは放送画質の期間が過ぎれば削除される）。
 *
 * @param ringRoot MIRUNE_RING_ROOT
 * @param source 変換の元（リング）
 * @returns 記録のリング上の位置
 * @throws {UnrecoverableError} リングを読めない、または記録がdata-fileにないとき
 */
export async function locateRingSource(
  ringRoot: string,
  source: ConvertRingSource,
): Promise<RingLocation> {
  let tsFile: string;
  let dataFile: string;
  try {
    [tsFile, dataFile] = await Promise.all([
      resolveExistingFileInside(ringRoot, source.tsFile),
      resolveExistingFileInside(ringRoot, source.dataFile),
    ]);
  } catch (error) {
    if (error instanceof PathRejected) {
      throw new UnrecoverableError(
        `全録から外した局のリングを読めない（${error.code === 'invalid_path' ? 'このマシンの全録の置き場の外' : 'ファイルがない'}）`,
      );
    }
    throw error;
  }
  const location = await locateRecord({ tsFile, dataFile, recordId: source.recordId });
  if (location === null) {
    throw new UnrecoverableError('全録から外した局のリングに記録がない（リングが削除された）');
  }
  return location;
}

/**
 * 保存先のDR（file）を、解き直したもの（作業領域のdecoded）に置き換える。暗号のままの元は、同じ場所に
 * `<名前>.scrambled.bak`で残す（すでにあれば、最初の元を残したままにする）。同じ場所にコピーしてから名前を替えるので、
 * 途中で止まっても、元のファイルは欠けない。
 *
 * @param decoded 解き直したファイル
 * @param file 置き換えるDRのファイル
 * @param sizeBytes 解き直したファイルの大きさ（バイト）。コピーの検証に使う
 * @throws {Error} コピーした大きさが合わないとき
 */
export async function replaceWithRedecoded(
  decoded: string,
  file: string,
  sizeBytes: number,
): Promise<void> {
  const partial = `${file}.decoded.partial`;
  try {
    await copyFile(decoded, partial);
    if ((await stat(partial)).size !== sizeBytes) throw new Error('写した大きさが合わない');
    await chmod(partial, (await stat(file)).mode & 0o777);
    const backup = `${file}${SCRAMBLED_BACKUP_SUFFIX}`;
    // ハードリンクで名前をもう1つ付ける（元の名前は、置き換えの瞬間まで元を指したまま）。付けられないファイルシステムでは、名前を替える
    await link(file, backup).catch(async (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rename(file, backup);
    });
    await rename(partial, file);
  } finally {
    await rm(partial, { force: true });
  }
}

/** 条件が整うまで待つ。試行回数を消費せず、delayMs後にもう一度やる（docs/design/skeleton.md §4.3） */
export class RetryLater extends Error {
  /**
   * @param message 待つ理由
   * @param delayMs 待ちに戻す時間（ミリ秒）
   */
  constructor(
    message: string,
    readonly delayMs: number,
  ) {
    super(message);
    this.name = 'RetryLater';
  }
}

/**
 * 保存先のマーカーがなければ、あとでやり直す（録画用のディスクが外れているあいだ、ルートのディスクへ書かない。
 * docs/design/installer.md §17）。確かめない種類（guardなし、MIRUNE_STORAGE_MARKERSにない）は何もしない。
 *
 * @param guard マーカーの確かめ。なければ確かめない
 * @param kind 確かめる保存先の種類
 * @param log マーカーがないときの警告を出すログ
 * @throws {RetryLater} マーカーがなく、録画用のディスクが外れていると見なすとき
 */
export async function requireStorageMarker(
  guard: StorageMarkerGuard | undefined,
  kind: StorageMarkerKind,
  log: Logger,
): Promise<void> {
  if (guard === undefined || (await guard.check(kind))) return;
  log.warn({ kind, marker: guard.markerPath(kind) }, '録画用のディスクの目印がないので、書かない');
  throw new RetryLater(
    `録画用のディスクが見つからない（${STORAGE_MARKER_LABELS[kind]}）`,
    STORAGE_MARKER_RETRY_MS,
  );
}
