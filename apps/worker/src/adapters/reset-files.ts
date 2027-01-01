/**
 * 全録の環境の初期化で消すファイルの一覧づくりと削除。
 *
 * 消すのは、環境変数のディレクトリの下で、Miruneの名前の形に合う通常のファイルだけ。呼び出す外部コマンドはない（ファイルシステムのみ）。
 *  - シンボリックリンクは消さず、たどらない。ルートの外のパスも消さない（{@link removeFileInside}と同じ確かめ方）
 *  - 名前の形に合わないファイルは消さずに「消さないファイル」として挙げる
 *  - ディレクトリは、空のときだけrmdirで消す（再帰の削除は持たない）
 *  - 録画の保存先（storages）の下だけを走査する。保存先の外の別のディレクトリには触れない
 *
 * 一覧づくり（{@link scanResetFiles}）は読むだけ。削除（{@link deleteResetTargets}）は一覧に載ったものだけを、もう一度確かめて消す。
 *
 * @see docs/design/reset.md §1.2、§3
 * @module
 */
import type { Dirent } from 'node:fs';
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  type ResetUnmatchedReason,
  isBackupPartialName,
  parseBackupName,
  parseOrphanName,
} from '@mirune/shared/domain';
import { sessionIdSchema } from '@mirune/shared/playback';
import { isInsideRoot } from '@mirune/shared/paths';
import { PathRejected, removeFileInside } from './storage';

/** 消すファイルの分類 */
export type ResetCategory =
  | 'ring'
  | 'orphan'
  | 'converted'
  | 'copy'
  | 'thumbnail'
  | 'partial'
  | 'work'
  | 'hls'
  | 'log'
  | 'state'
  | 'backup';

// --- 名前の形（純粋な関数） --------------------------------------------------

/**
 * 全録のリングのディレクトリの直下にある、mirakcのファイル（<サービスID>.ts、.jsonと、そのバックアップ・一時ファイル・退避）か
 *
 * @param name ファイル名
 * @returns 名前の形に合えば真
 */
export function isRingName(name: string): boolean {
  return (
    /^\d{1,12}\.(ts|json)$/.test(name) ||
    /^\d{1,12}\.json\.(bak\.1|bak\.2|bak\.tmp|restore\.tmp|new)$/.test(name) ||
    /^\d{1,12}\.json\.broken-\d{8}-\d{6}(-\d+)?$/.test(name)
  );
}

/**
 * orphan/ の下の、外した局のリング（<ID>.ts.<秒>、<ID>.json[.bak.N].<秒>）か
 *
 * @param name ファイル名
 * @returns 名前の形に合えば真
 */
export const isOrphanName = (name: string): boolean => parseOrphanName(name) !== null;

/**
 * 変換済み・DRのコピー・サムネイルのディレクトリの下の名前を分類する
 *
 * @param name ファイル名
 * @returns 分類。形に合わなければnull
 */
export function archiveCategory(
  name: string,
): 'converted' | 'copy' | 'thumbnail' | 'partial' | null {
  if (name.endsWith('.ts.partial')) return 'partial';
  if (name.endsWith('-broadcast.ts')) return 'copy';
  if (name.endsWith('.ts')) return 'converted';
  // サムネイルと、シークバーのストーリーボード（.sb-<n>.jpgと.sb.json。storyboard.md §4）と、セクションの一覧（.sections.json）
  if (name.endsWith('.jpg') || name.endsWith('.sb.json') || name.endsWith('.sections.json')) {
    return 'thumbnail';
  }
  return null;
}

/**
 * 変換の作業領域（<実体の番号>/）の中の、変換が作るファイルか
 *
 * @param name ファイル名
 * @returns 変換が作るファイルの名前なら真
 */
export const isWorkFileName = (name: string): boolean =>
  ['src.ts', 'out.ts', 'video.ts', 'out.jpg', 'extracted.json'].includes(name);

const WORK_DIR_NAME = /^\d+$/;
/** 再生の速さのためのキャッシュ。録画ではないので消さない */
const WORK_KEEP_DIRS = new Set(['cuda-cache']);
/** ジョブのログ（logs/jobs/<ジョブID>.log） */
const JOB_LOG_NAME = /^[A-Za-z0-9._-]+\.log$/;

const STATE_DIRS = new Set(['current', 'previous', 'next', 'rejected']);
// チューナー別のmirakcの形（docs/design/timeshift-hot-change.md §4.4）の一覧・直前の反映の記録・移行のマーカーも、mirakcの状態
const STATE_FILE =
  /^(apply-result|reload|\.data-errors|layout\.tsv|previous-layout\.tsv|\.last-(reload|changed|removed)|migrate-to-shards|migrate-prepared\.json|stop-reason)$/;
const STATE_RESULT = /^\.?(repair|restart)-[A-Za-z0-9._-]+\.result(\.tmp)?$/;
const STATE_CONFIG_FILE = /^(config\.yml|ring-plan\.(tsv|json)|layout\.tsv)(\.tmp)?$/;
const STATE_FIFO = '.mirakc-log.fifo';
/** チューナー別のmirakcの名前（shards/<名前>/、.run/<名前>.pid） */
const SHARD_NAME = /^[A-Za-z0-9_-]+$/;

// --- 一覧 --------------------------------------------------------------------

/** 消すファイル1つ */
export interface ResetTarget {
  /** ファイルの絶対パス */
  path: string;
  /** ファイルの大きさ（バイト） */
  bytes: number;
  category: ResetCategory;
  /** 通常のファイルか、名前つきパイプ（mirakcのログの経路）か */
  kind: 'file' | 'fifo';
  /** このファイルがすべての下になければならないルート */
  roots: string[];
}

/** 名前の形・種類が合わずに消さないファイル */
export interface ResetUnmatched {
  path: string;
  /** 消さない理由 */
  reason: ResetUnmatchedReason;
}

/** 中身を消したあとで、空なら消すディレクトリ */
export interface ResetDirCandidate {
  path: string;
  /** このディレクトリが下になければならないルート */
  root: string;
}

/** {@link scanResetFiles}の結果 */
export interface ResetScan {
  /** 消すファイル */
  targets: ResetTarget[];
  /** 消さないファイル */
  unmatched: ResetUnmatched[];
  /** 中身を消したあとで、空なら消すディレクトリ（ルートそのものは入れない） */
  dirs: ResetDirCandidate[];
}

/** 初期化で調べるディレクトリ */
export interface ResetPaths {
  /** 全録のリングのルート */
  ringRoot: string;
  /** 変換済み・DRのコピーのルート */
  archiveRoot: string;
  /** 変換の作業領域 */
  workDir: string;
  /** HLSのセッションのディレクトリ */
  hlsDir: string;
  /** ログのディレクトリ */
  logDir: string;
  /** mirakc Aの状態ディレクトリ */
  mirakcADir: string;
  /** mirakc Bの状態ディレクトリ */
  mirakcBDir: string;
  /** バックアップのディレクトリ */
  backupDir: string;
  /** 登録された録画の保存先（storages、kind = ring）のパス。空ならringRootとその1つ下のディレクトリを調べる */
  ringStorages: readonly string[];
  /** 走査する変換済みの保存先（storages、kind = archive）のパス。空なら走査しない（DBのpathだけ） */
  archiveSweeps: readonly string[];
  /** DBのprogram_mediaのpath、thumbnail_path、data_path */
  dbFiles: readonly string[];
  /** バックアップも消す（直前に取った、いちばん新しいbefore-resetは残す） */
  purgeBackups: boolean;
}

/** 走査するディレクトリの深さの上限 */
const MAX_DEPTH = 8;

const isMissing = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error.code === 'ENOENT' || error.code === 'ENOTDIR');

/**
 * ルートとして使える深さか。`/`や`/srv`のような浅いパスをルートにされても、走査しない
 *
 * @param root ルートのパス
 * @returns 絶対パスで、深さが2以上なら真
 */
export function isSafeRoot(root: string): boolean {
  if (!isAbsolute(root)) return false;
  return resolve(root).split(sep).filter(Boolean).length >= 2;
}

async function entriesOf(dir: string): Promise<Dirent[] | null> {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

class Collector {
  readonly targets = new Map<string, ResetTarget>();
  readonly unmatched = new Map<string, ResetUnmatched>();
  readonly dirs = new Map<string, ResetDirCandidate>();

  async addFile(
    path: string,
    category: ResetCategory,
    roots: string[],
    kind: 'file' | 'fifo' = 'file',
  ): Promise<void> {
    if (this.targets.has(path)) return;
    let bytes = 0;
    try {
      bytes = (await lstat(path)).size;
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    this.targets.set(path, { path, bytes, category, kind, roots });
  }

  skip(path: string, reason: ResetUnmatchedReason): void {
    if (!this.unmatched.has(path)) this.unmatched.set(path, { path, reason });
  }

  dir(path: string, root: string): void {
    if (!this.dirs.has(path)) this.dirs.set(path, { path, root });
  }
}

/**
 * root（ルート）の下にあるdirを、実パスまで確かめる
 *
 * @param root ルートのパス
 * @param dir 確かめるディレクトリ
 * @returns 下にあれば真。外ならfalse（呼び出し側が一覧に挙げる）
 */
async function insideRealRoot(root: string, dir: string): Promise<boolean> {
  if (!isInsideRoot(root, dir, { allowRoot: true })) return false;
  try {
    const realRoot = await realpath(root);
    const realDir = await realpath(dir);
    return isInsideRoot(realRoot, realDir, { allowRoot: true });
  } catch (error) {
    if (isMissing(error)) return true; // ない場所は、掃くものがないだけ
    throw error;
  }
}

async function scanRingDir(c: Collector, ringRoot: string, dir: string): Promise<void> {
  const entries = await entriesOf(dir);
  if (entries === null) return;
  const roots = dir === ringRoot ? [ringRoot] : [ringRoot, dir];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isSymbolicLink()) {
      if (isRingName(e.name) || e.name === 'orphan') c.skip(full, 'symlink');
      continue;
    }
    if (e.isDirectory()) {
      if (e.name === 'orphan') await scanOrphanDir(c, ringRoot, dir, full);
      continue;
    }
    if (!e.isFile()) {
      c.skip(full, 'kind');
      continue;
    }
    if (isRingName(e.name)) await c.addFile(full, 'ring', roots);
    else c.skip(full, 'name');
  }
}

async function scanOrphanDir(
  c: Collector,
  ringRoot: string,
  storageDir: string,
  orphanDir: string,
): Promise<void> {
  const entries = await entriesOf(orphanDir);
  if (entries === null) return;
  const roots = storageDir === ringRoot ? [ringRoot, orphanDir] : [ringRoot, storageDir, orphanDir];
  c.dir(orphanDir, ringRoot);
  for (const e of entries) {
    const full = join(orphanDir, e.name);
    if (e.isSymbolicLink()) {
      c.skip(full, 'symlink');
    } else if (!e.isFile()) {
      if (!e.isDirectory()) c.skip(full, 'kind');
    } else if (isOrphanName(e.name)) {
      await c.addFile(full, 'orphan', roots);
    } else {
      c.skip(full, 'name');
    }
  }
}

async function sweepArchive(
  c: Collector,
  archiveRoot: string,
  sweepRoot: string,
  dir: string,
  depth: number,
): Promise<void> {
  const entries = await entriesOf(dir);
  if (entries === null) return;
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isSymbolicLink()) {
      c.skip(full, 'symlink');
    } else if (e.isDirectory()) {
      if (depth < MAX_DEPTH) {
        c.dir(full, archiveRoot);
        await sweepArchive(c, archiveRoot, sweepRoot, full, depth + 1);
      }
    } else if (!e.isFile()) {
      c.skip(full, 'kind');
    } else {
      const category = archiveCategory(e.name);
      if (category === null) c.skip(full, 'name');
      else await c.addFile(full, category, [archiveRoot, sweepRoot]);
    }
  }
}

async function scanWork(c: Collector, workDir: string): Promise<void> {
  const entries = await entriesOf(workDir);
  if (entries === null) return;
  for (const e of entries) {
    if (WORK_KEEP_DIRS.has(e.name) || !e.isDirectory() || !WORK_DIR_NAME.test(e.name)) continue;
    const dir = join(workDir, e.name);
    c.dir(dir, workDir);
    for (const f of (await entriesOf(dir)) ?? []) {
      const full = join(dir, f.name);
      if (f.isSymbolicLink()) c.skip(full, 'symlink');
      else if (!f.isFile()) c.skip(full, 'kind');
      else if (isWorkFileName(f.name)) await c.addFile(full, 'work', [workDir, dir]);
      else c.skip(full, 'name');
    }
  }
}

async function scanHls(c: Collector, hlsDir: string): Promise<void> {
  const entries = await entriesOf(hlsDir);
  if (entries === null) return;
  for (const e of entries) {
    if (!sessionIdSchema.safeParse(e.name).success) continue;
    const dir = join(hlsDir, e.name);
    if (e.isSymbolicLink()) {
      c.skip(dir, 'symlink');
      continue;
    }
    if (!e.isDirectory()) continue;
    c.dir(dir, hlsDir);
    for (const f of (await entriesOf(dir)) ?? []) {
      const full = join(dir, f.name);
      if (f.isSymbolicLink()) c.skip(full, 'symlink');
      else if (f.isFile()) await c.addFile(full, 'hls', [hlsDir, dir]);
      else c.skip(full, 'kind');
    }
  }
}

async function scanLogs(c: Collector, logDir: string): Promise<void> {
  const jobsDir = join(logDir, 'jobs');
  for (const e of (await entriesOf(jobsDir)) ?? []) {
    const full = join(jobsDir, e.name);
    if (e.isSymbolicLink()) c.skip(full, 'symlink');
    else if (!e.isFile()) {
      if (!e.isDirectory()) c.skip(full, 'kind');
    } else if (JOB_LOG_NAME.test(e.name)) await c.addFile(full, 'log', [logDir, jobsDir]);
    else c.skip(full, 'name');
  }
}

/**
 * 番組情報のキャッシュ（epg/）の中を走査する
 *
 * @param c 集める入れ物
 * @param stateDir 状態ディレクトリ
 * @param dir 走査するディレクトリ
 * @param depth 現在の深さ
 * @param epgRoot その epg/（ルートか、チューナー別のmirakcの shards/<名前>/epg）
 */
async function scanEpg(
  c: Collector,
  stateDir: string,
  dir: string,
  depth: number,
  epgRoot: string = dir,
): Promise<void> {
  for (const e of (await entriesOf(dir)) ?? []) {
    const full = join(dir, e.name);
    if (e.isSymbolicLink()) c.skip(full, 'symlink');
    else if (e.isDirectory()) {
      if (depth < MAX_DEPTH) {
        c.dir(full, stateDir);
        await scanEpg(c, stateDir, full, depth + 1, epgRoot);
      }
    } else if (e.isFile()) await c.addFile(full, 'state', [stateDir, epgRoot]);
    else c.skip(full, 'kind');
  }
}

/**
 * 設定のディレクトリ（current/ など）の中を走査する。チューナー別のmirakcの形のnext/・rejected/ には、チューナー別のmirakcごとのshards/<名前>/ がある
 *
 * @param c 集める入れ物
 * @param stateDir 状態ディレクトリ
 * @param dir 走査するディレクトリ
 * @param allowShards shards/ を辿るか
 */
async function scanConfigDir(
  c: Collector,
  stateDir: string,
  dir: string,
  allowShards: boolean,
): Promise<void> {
  c.dir(dir, stateDir);
  for (const f of (await entriesOf(dir)) ?? []) {
    const inner = join(dir, f.name);
    if (f.isSymbolicLink()) c.skip(inner, 'symlink');
    else if (f.isDirectory() && allowShards && f.name === 'shards') {
      c.dir(inner, stateDir);
      for (const shard of (await entriesOf(inner)) ?? []) {
        const shardDir = join(inner, shard.name);
        if (shard.isSymbolicLink()) c.skip(shardDir, 'symlink');
        else if (!shard.isDirectory() || !SHARD_NAME.test(shard.name)) c.skip(shardDir, 'name');
        else await scanConfigDir(c, stateDir, shardDir, false);
      }
    } else if (!f.isFile()) c.skip(inner, 'kind');
    else if (STATE_CONFIG_FILE.test(f.name)) await c.addFile(inner, 'state', [stateDir, dir]);
    else c.skip(inner, 'name');
  }
}

/**
 * 状態ディレクトリ（ルート、またはチューナー別のmirakcの shards/<名前>/）の中身を走査する
 *
 * @param c 集める入れ物
 * @param stateDir 状態ディレクトリ
 * @param dir 走査するディレクトリ
 * @param root ルートの状態ディレクトリか
 */
async function scanStateEntries(c: Collector, stateDir: string, dir: string, root: boolean) {
  const entries = await entriesOf(dir);
  if (entries === null) return;
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isSymbolicLink()) {
      if (STATE_DIRS.has(e.name) || e.name === 'epg' || e.name === 'shards')
        c.skip(full, 'symlink');
      continue;
    }
    if (e.isDirectory()) {
      if (e.name === 'epg') {
        // ルートのepg/ は残す（mirakcはcache-dirがないと起動しない）。中のファイルだけを消す。チューナー別のmirakcのepg/ はチューナー別のmirakcごと消す
        // （チューナー別のmirakcのentrypointが起動のときに作る）
        if (!root) c.dir(full, stateDir);
        await scanEpg(c, stateDir, full, 0);
      } else if (STATE_DIRS.has(e.name)) {
        await scanConfigDir(c, stateDir, full, root);
      } else if (root && e.name === 'shards') {
        c.dir(full, stateDir);
        for (const shard of (await entriesOf(full)) ?? []) {
          const shardDir = join(full, shard.name);
          if (shard.isSymbolicLink()) c.skip(shardDir, 'symlink');
          else if (!shard.isDirectory() || !SHARD_NAME.test(shard.name)) c.skip(shardDir, 'name');
          else {
            c.dir(shardDir, stateDir);
            await scanStateEntries(c, stateDir, shardDir, false);
          }
        }
      } else if (root && e.name === '.run') {
        c.dir(full, stateDir);
        for (const f of (await entriesOf(full)) ?? []) {
          const inner = join(full, f.name);
          if (f.isSymbolicLink()) c.skip(inner, 'symlink');
          else if (f.isFile() && /^[A-Za-z0-9_-]+\.(pid|tsv)$/.test(f.name))
            await c.addFile(inner, 'state', [stateDir, full]);
          else c.skip(inner, 'name');
        }
      }
      continue;
    }
    if (e.name === STATE_FIFO) {
      if (e.isFIFO()) await c.addFile(full, 'state', [stateDir, dir], 'fifo');
      else c.skip(full, 'kind');
    } else if (!e.isFile()) {
      c.skip(full, 'kind');
    } else if (STATE_FILE.test(e.name) || STATE_RESULT.test(e.name)) {
      await c.addFile(full, 'state', [stateDir, dir]);
    } else {
      c.skip(full, 'name');
    }
  }
}

/**
 * mirakcの状態ディレクトリ（設定、反映のシグナルと結果、番組情報のキャッシュ、チューナー別のmirakcごとの状態）を走査する。ディレクトリ自体は残す
 *
 * @param c 集める入れ物
 * @param stateDir 状態ディレクトリ
 */
async function scanState(c: Collector, stateDir: string): Promise<void> {
  await scanStateEntries(c, stateDir, stateDir, true);
}

async function scanBackups(c: Collector, backupDir: string): Promise<void> {
  const entries = await entriesOf(backupDir);
  if (entries === null) return;
  // 直前に取ったbefore-resetのうち、いちばん新しい1本は残す
  let keep: { name: string; at: number } | null = null;
  for (const e of entries) {
    const parsed = e.isFile() ? parseBackupName(e.name) : null;
    if (parsed?.kind === 'before_reset' && (keep === null || parsed.at.getTime() > keep.at)) {
      keep = { name: e.name, at: parsed.at.getTime() };
    }
  }
  for (const e of entries) {
    const full = join(backupDir, e.name);
    if (e.isSymbolicLink()) {
      c.skip(full, 'symlink');
    } else if (!e.isFile()) {
      if (!e.isDirectory()) c.skip(full, 'kind');
    } else if (parseBackupName(e.name) !== null || isBackupPartialName(e.name)) {
      if (e.name !== keep?.name) await c.addFile(full, 'backup', [backupDir]);
    } else {
      c.skip(full, 'name');
    }
  }
}

/**
 * DBの行が指すファイルを集める。ルート（変換済み・DRのコピー、全録から外した局のリング）の下で、名前の形に合うものだけ
 *
 * @param c 集める入れ物
 * @param paths 調べるディレクトリ
 * @param path DBに入っていたファイルのパス
 */
async function scanDbFile(c: Collector, paths: ResetPaths, path: string): Promise<void> {
  if (!isAbsolute(path)) {
    c.skip(path, 'outside');
    return;
  }
  const full = resolve(path);
  const name = basename(full);
  let roots: string[];
  let category: ResetCategory | null;
  if (isInsideRoot(paths.archiveRoot, full, { allowRoot: false })) {
    roots = [paths.archiveRoot];
    category = archiveCategory(name);
  } else if (isInsideRoot(paths.ringRoot, full, { allowRoot: false })) {
    roots = [paths.ringRoot];
    category = isOrphanName(name) && basename(dirname(full)) === 'orphan' ? 'orphan' : null;
  } else {
    c.skip(full, 'outside');
    return;
  }
  let info;
  try {
    info = await lstat(full);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (info.isSymbolicLink()) c.skip(full, 'symlink');
  else if (!info.isFile()) c.skip(full, 'kind');
  else if (category === null) c.skip(full, 'name');
  else await c.addFile(full, category, roots);
}

/**
 * 消すファイルの一覧づくり。読むだけ（何も変えない）
 *
 * @param paths 調べるディレクトリ
 * @returns 消すファイル、消さないファイル、消すかもしれないディレクトリ
 * @throws ルートが浅すぎるとき
 */
export async function scanResetFiles(paths: ResetPaths): Promise<ResetScan> {
  const c = new Collector();
  const roots = [
    paths.ringRoot,
    paths.archiveRoot,
    paths.workDir,
    paths.hlsDir,
    paths.logDir,
    paths.mirakcADir,
    paths.mirakcBDir,
    ...(paths.purgeBackups ? [paths.backupDir] : []),
  ];
  for (const root of roots) {
    if (!isSafeRoot(root)) throw new Error(`置き場のパスが浅すぎるので掃かない：${root}`);
  }

  // リング：登録された保存先。行がなければ、ルートそのものと、その1つ下のディレクトリ
  const ringDirs: string[] = [];
  if (paths.ringStorages.length > 0) {
    for (const storage of paths.ringStorages) {
      if (await insideRealRoot(paths.ringRoot, storage)) ringDirs.push(storage);
      else c.skip(storage, 'outside');
    }
  } else {
    ringDirs.push(paths.ringRoot);
    for (const e of (await entriesOf(paths.ringRoot)) ?? []) {
      // orphan/ は、ルートそのものの調べの中で扱う（保存先として調べると、中のファイルが形に合わないことになる）
      if (e.isDirectory() && e.name !== 'orphan') ringDirs.push(join(paths.ringRoot, e.name));
    }
  }
  for (const dir of ringDirs) await scanRingDir(c, paths.ringRoot, dir);

  // 変換済み・DRのコピー：登録された保存先の下だけ。DBの行が指すファイルも
  for (const sweep of paths.archiveSweeps) {
    if (await insideRealRoot(paths.archiveRoot, sweep)) {
      await sweepArchive(c, paths.archiveRoot, sweep, sweep, 0);
    } else {
      c.skip(sweep, 'outside');
    }
  }
  for (const file of paths.dbFiles) await scanDbFile(c, paths, file);

  await scanWork(c, paths.workDir);
  await scanHls(c, paths.hlsDir);
  await scanLogs(c, paths.logDir);
  await scanState(c, paths.mirakcADir);
  if (resolve(paths.mirakcBDir) !== resolve(paths.mirakcADir)) {
    await scanState(c, paths.mirakcBDir);
  }
  if (paths.purgeBackups) await scanBackups(c, paths.backupDir);

  return {
    targets: [...c.targets.values()],
    unmatched: [...c.unmatched.values()],
    dirs: [...c.dirs.values()],
  };
}

// --- 削除 --------------------------------------------------------------------

/** {@link deleteResetTargets}の結果 */
export interface ResetDeleteResult {
  /** 消したファイルの数 */
  removed: number;
  /** 消したファイルの大きさの合計（バイト） */
  bytes: number;
  /** 分類ごとの内訳 */
  byCategory: Partial<Record<ResetCategory, { files: number; bytes: number }>>;
  /** 消せなかったもの（権限、ルートの外と判明、など）。残して続ける */
  failed: { path: string; message: string }[];
  /** 消したディレクトリの数 */
  dirsRemoved: number;
}

/**
 * 消せなかった理由を利用者向けの文にする
 *
 * @param error 捕まえた例外
 * @returns 理由の文
 */
const messageOf = (error: unknown): string => {
  if (error instanceof PathRejected) return error.message;
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = String(error.code);
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return `権限がない（${code}）`;
  }
  return error instanceof Error ? error.message : String(error);
};

/**
 * 名前つきパイプを消す。ルートの下で、シンボリックリンクをたどらないものだけ
 *
 * @param root ルートのパス
 * @param path 消すパイプのパス
 * @returns 消したら`removed`、すでになければ`missing`
 * @throws 外を指している・名前つきパイプでないとき、{@link PathRejected}
 */
async function removeFifoInside(root: string, path: string): Promise<'removed' | 'missing'> {
  const full = resolve(path);
  if (!isInsideRoot(root, full, { allowRoot: false }))
    throw new PathRejected('invalid_path', '置き場の外を指している');
  let info;
  try {
    info = await lstat(full);
  } catch (error) {
    if (isMissing(error)) return 'missing';
    throw error;
  }
  if (!info.isFIFO()) throw new PathRejected('invalid_path', '名前つきパイプでない');
  const parent = await realpath(dirname(full));
  if (!isInsideRoot(await realpath(root), join(parent, basename(full)), { allowRoot: false })) {
    throw new PathRejected('invalid_path', '置き場の外を指している');
  }
  try {
    await unlink(join(parent, basename(full)));
  } catch (error) {
    if (isMissing(error)) return 'missing';
    throw error;
  }
  return 'removed';
}

/**
 * 空のディレクトリだけを消す（ルートの下の、シンボリックリンクでないもの）
 *
 * @param root ルートのパス
 * @param dir 消すディレクトリ
 * @returns 消したら真。空でない・すでにない・権限がない・外のときは偽
 */
async function removeEmptyDirInside(root: string, dir: string): Promise<boolean> {
  const full = resolve(dir);
  if (!isInsideRoot(root, full, { allowRoot: false })) return false;
  try {
    const info = await lstat(full);
    if (!info.isDirectory()) return false;
    if (
      !isInsideRoot(await realpath(root), join(await realpath(dirname(full)), basename(full)), {
        allowRoot: false,
      })
    ) {
      return false;
    }
    await rmdir(full);
    return true;
  } catch {
    // 空でない（ENOTEMPTY）、すでにない、権限がない：どれも残して続ける
    return false;
  }
}

/**
 * 一覧に載ったファイルを消す。1つずつルートの下か確かめ直す。消せないものはfailedに挙げて続ける
 *
 * @param scan {@link scanResetFiles}の結果
 * @returns 消した数、分類ごとの内訳、消せなかったもの
 */
export async function deleteResetTargets(scan: ResetScan): Promise<ResetDeleteResult> {
  const result: ResetDeleteResult = {
    removed: 0,
    bytes: 0,
    byCategory: {},
    failed: [],
    dirsRemoved: 0,
  };
  for (const target of scan.targets) {
    try {
      const outcome =
        target.kind === 'fifo'
          ? await removeFifoInside(target.roots[0] ?? '', target.path)
          : await removeFileInside(target.roots, target.path);
      if (outcome === 'removed') {
        result.removed += 1;
        result.bytes += target.bytes;
        const entry = result.byCategory[target.category] ?? { files: 0, bytes: 0 };
        entry.files += 1;
        entry.bytes += target.bytes;
        result.byCategory[target.category] = entry;
      }
    } catch (error) {
      result.failed.push({ path: target.path, message: messageOf(error) });
    }
  }
  // 深いディレクトリから。中に残りがあれば消えない
  const dirs = [...scan.dirs].sort((a, b) => b.path.length - a.path.length);
  for (const d of dirs) {
    if (await removeEmptyDirInside(d.root, d.path)) result.dirsRemoved += 1;
  }
  return result;
}

/**
 * 一覧を分類ごとに数える（確認の一覧と、消した結果の表示）
 *
 * @param scan 一覧
 * @returns 分類ごとのファイル数と大きさ（バイト）
 */
export function summarizeScan(
  scan: Pick<ResetScan, 'targets'>,
): Partial<Record<ResetCategory, { files: number; bytes: number }>> {
  const out: Partial<Record<ResetCategory, { files: number; bytes: number }>> = {};
  for (const t of scan.targets) {
    const entry = out[t.category] ?? { files: 0, bytes: 0 };
    entry.files += 1;
    entry.bytes += t.bytes;
    out[t.category] = entry;
  }
  return out;
}
