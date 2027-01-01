/**
 * 設定と番組情報（Postgres）のバックアップ。
 *
 * 呼び出す外部コマンド：pg_dump、pg_restore。バックアップのディレクトリ（MIRUNE_BACKUP_DIR）はDBとは別のディスクを渡す。
 *  - 取る：pg_dumpのcustom形式を`<名前>.partial`に書き、pg_restore --listで読めることを確かめてから、正式な名前にrenameする
 *    （途中で落ちても、正式な名前のファイルは完全なものだけ）
 *  - 戻す：pg_restore --clean --if-exists --single-transaction。途中で失敗すれば、何も変わらない
 *  - 消す：世代の整理で、バックアップの名前の形に合うファイルのみ。バックアップのディレクトリの下の通常ファイルで、シンボリックリンクを
 *    たどらないものだけを消す（自動削除の{@link removeFileInside}と同じ確かめ方）
 *
 * DBのパスワードは環境変数（PGPASSWORD）で渡し、コマンドの引数・ログ・ファイル名には出さない。
 *
 * @module
 */
import { type Stats } from 'node:fs';
import { access, constants, lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type BackupKind,
  STALE_PARTIAL_MS,
  type RotationOptions,
  backupFileName,
  backupPartialName,
  isBackupPartialName,
  parseBackupName,
  planBackupRotation,
} from '@mirune/shared/domain';
import { run } from './process/run';
import { PathRejected, removeFileInside } from './storage';

/** バックアップの失敗の種類 */
export type BackupFailureKind =
  /** pg_dump・pg_restoreが見つからない */
  | 'tool_missing'
  /** バックアップのディレクトリがない・書き込めない */
  | 'directory'
  /** ディレクトリの空きが足りない */
  | 'space'
  /** pg_dumpが失敗した（DBにつながらない、など） */
  | 'dump'
  /** できたファイルが読めない */
  | 'verify'
  /** pg_restoreが失敗した */
  | 'restore'
  /** 戻すバックアップがない（名前の形が違う場合を含む） */
  | 'not_found';

/** バックアップの失敗。`failure`で種類を区別する */
export class BackupError extends Error {
  /**
   * @param failure 失敗の種類
   * @param message メッセージ
   */
  constructor(
    readonly failure: BackupFailureKind,
    message: string,
  ) {
    super(message);
    this.name = 'BackupError';
  }
}

/** pg_dump・pg_restoreのパス。見つからなければnull */
export interface PgTools {
  pgDump: string | null;
  pgRestore: string | null;
}

/**
 * DATABASE_URLをlibpqの環境変数にする（パスワードを引数に出さないため）
 *
 * @param databaseUrl DBの接続URL
 * @returns PGHOST、PGDATABASE、PGPORT、PGUSER、PGPASSWORD、PGSSLMODEなどの環境変数
 */
export function pgConnectionEnv(databaseUrl: string): Record<string, string> {
  const url = new URL(databaseUrl);
  const env: Record<string, string> = {
    PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
    PGAPPNAME: 'mirune-backup',
  };
  if (url.port !== '') env.PGPORT = url.port;
  if (url.username !== '') env.PGUSER = decodeURIComponent(url.username);
  if (url.password !== '') env.PGPASSWORD = decodeURIComponent(url.password);
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode !== null) env.PGSSLMODE = sslmode;
  return env;
}

/**
 * 例外のエラーコードが一致するか
 *
 * @param error 捕まえた例外
 * @param code 比べるコード（`ENOENT`など）
 * @returns 一致すれば真
 */
const isCode = (error: unknown, code: string): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === code;

/**
 * バックアップのディレクトリを用意して、書き込めることを確かめる。親（マウントの口）がなければ作らずに失敗にする
 *
 * @param dir バックアップのディレクトリ
 * @throws 作れない・ディレクトリでない・書き込めないとき、{@link BackupError}（`directory`）
 */
export async function ensureBackupDir(dir: string): Promise<void> {
  try {
    await mkdir(dir);
  } catch (error) {
    if (!isCode(error, 'EEXIST')) {
      throw new BackupError(
        'directory',
        `バックアップの置き場を用意できない（${dir}）：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  try {
    if (!(await stat(dir)).isDirectory()) {
      throw new BackupError('directory', `バックアップの置き場がディレクトリではない（${dir}）`);
    }
    await access(dir, constants.W_OK);
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError('directory', `バックアップの置き場に書き込めない（${dir}）`);
  }
}

/** バックアップの1件 */
export interface BackupEntry {
  /** ファイル名 */
  name: string;
  kind: BackupKind;
  /** 名前に入っている取った時刻 */
  at: Date;
  /** ファイルの大きさ（バイト） */
  sizeBytes: number;
}

/** バックアップのディレクトリの一覧 */
export interface BackupListing {
  /** 新しい順 */
  entries: BackupEntry[];
  /** 書きかけ（`.partial`）とその更新時刻 */
  partials: { name: string; mtimeMs: number }[];
}

/**
 * ディレクトリのバックアップを新しい順に挙げる
 *
 * @param dir バックアップのディレクトリ
 * @returns バックアップと書きかけの一覧。ディレクトリがなければ空
 */
export async function listBackups(dir: string): Promise<BackupListing> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isCode(error, 'ENOENT')) return { entries: [], partials: [] };
    throw error;
  }
  const entries: BackupEntry[] = [];
  const partials: BackupListing['partials'] = [];
  for (const name of names) {
    const parsed = parseBackupName(name);
    let info: Stats;
    try {
      // シンボリックリンクは数えない（世代の整理で消す対象にもしない）
      info = await lstat(join(dir, name));
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    if (parsed !== null) {
      entries.push({ name, kind: parsed.kind, at: parsed.at, sizeBytes: info.size });
    } else if (isBackupPartialName(name)) {
      partials.push({ name, mtimeMs: info.mtimeMs });
    }
  }
  entries.sort((a, b) => b.at.getTime() - a.at.getTime() || (a.name < b.name ? 1 : -1));
  return { entries, partials };
}

/**
 * {@link CommandError}などから標準エラーの末尾を取得する
 *
 * @param error 捕まえた例外
 * @returns 標準エラーの末尾。なければ空文字列
 */
const stderrOf = (error: unknown): string => {
  if (typeof error === 'object' && error !== null && 'result' in error) {
    const result = (error as { result?: { stderrTail?: string } }).result;
    return result?.stderrTail ?? '';
  }
  return '';
};

/**
 * 例外のメッセージを取得する
 *
 * @param error 捕まえた例外
 * @returns メッセージ
 */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * バックアップを1本取る。できたら正式な名前で返す。失敗したら書きかけを消す
 *
 * @param input 取り方の指定
 * @returns できたバックアップ
 * @throws 失敗したとき、{@link BackupError}
 */
export async function createBackup(input: {
  /** バックアップのディレクトリ */
  dir: string;
  /** DBの接続URL */
  databaseUrl: string;
  /** pg_dump・pg_restoreのパス */
  tools: PgTools;
  /** 取る時刻（ファイル名に入る） */
  now: Date;
  /** 種類。省略時は`regular` */
  kind?: BackupKind;
  /** 中断のシグナル */
  signal?: AbortSignal;
  /** pg_dumpなど1回ごとの時間切れ（ミリ秒）。省略時は30分 */
  timeoutMs?: number;
}): Promise<BackupEntry> {
  const { dir, tools } = input;
  if (tools.pgDump === null || tools.pgRestore === null) {
    throw new BackupError(
      'tool_missing',
      'pg_dumpまたはpg_restoreが見つからない（イメージにpostgresql-clientを入れる）',
    );
  }
  await ensureBackupDir(dir);

  const kind = input.kind ?? 'regular';
  const name = backupFileName(input.now, kind);
  const finalPath = join(dir, name);
  const partialPath = join(dir, backupPartialName(name));
  const env = pgConnectionEnv(input.databaseUrl);
  const timeoutMs = input.timeoutMs ?? 30 * 60_000;
  const common = {
    env,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    timeoutMs,
  };

  try {
    const dump = await run({
      command: tools.pgDump,
      args: ['--format=custom', '--no-owner', '--no-acl', `--file=${partialPath}`],
      ...common,
    });
    if (dump.exitCode !== 0) {
      const detail = dump.stderrTail.trim().split('\n').slice(-3).join(' / ');
      throw new BackupError(
        /No space left on device/i.test(dump.stderrTail) ? 'space' : 'dump',
        `pg_dumpが失敗した（${dump.timedOut ? '時間切れ' : `終了コード${dump.exitCode}`}）：${detail}`,
      );
    }
    const size = (await stat(partialPath)).size;
    if (size <= 0) throw new BackupError('verify', 'できたバックアップが空');
    // 目次を読めること（壊れたファイルを正式な名前にしない）
    const verify = await run({
      command: tools.pgRestore,
      args: ['--list', partialPath],
      ...common,
    });
    if (verify.exitCode !== 0) {
      throw new BackupError(
        'verify',
        `できたバックアップを読めない：${verify.stderrTail.trim().split('\n').slice(-2).join(' / ')}`,
      );
    }
    // 書き込みを確実にしてから、正式な名前にする
    const handle = await open(partialPath, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(partialPath, finalPath);
    return { name, kind, at: input.now, sizeBytes: size };
  } catch (error) {
    await rm(partialPath, { force: true }).catch(() => undefined);
    if (error instanceof BackupError) throw error;
    if (isCode(error, 'ENOSPC')) throw new BackupError('space', '置き場の空きがない');
    if (isCode(error, 'EACCES') || isCode(error, 'EPERM') || isCode(error, 'EROFS')) {
      throw new BackupError('directory', `バックアップの置き場に書き込めない（${dir}）`);
    }
    if (isCode(error, 'ENOENT') && (error as NodeJS.ErrnoException).syscall?.startsWith('spawn')) {
      throw new BackupError('tool_missing', `pg_dumpを起動できない：${messageOf(error)}`);
    }
    throw new BackupError('dump', `${messageOf(error)} ${stderrOf(error)}`.trim());
  }
}

/**
 * バックアップのファイルを消す。名前の形が合い、ディレクトリの下の通常ファイルだけ
 *
 * @param dir バックアップのディレクトリ
 * @param names 消すファイル名
 * @returns 消した本数
 * @throws バックアップの名前の形でないとき、{@link PathRejected}
 */
export async function removeBackups(dir: string, names: readonly string[]): Promise<number> {
  let removed = 0;
  for (const name of names) {
    if (parseBackupName(name) === null && !isBackupPartialName(name)) {
      throw new PathRejected('invalid_path', `バックアップの名前でない: ${name}`);
    }
    if ((await removeFileInside([dir], join(dir, name))) === 'removed') removed += 1;
  }
  return removed;
}

/** {@link rotateBackups}の結果 */
export interface RotationResult {
  /** 残したバックアップのファイル名 */
  kept: string[];
  /** 消したバックアップのファイル名 */
  removed: string[];
  /** 片づけた書きかけ */
  partialsRemoved: string[];
}

/**
 * 世代の整理：残す世代に当たらないバックアップと、古い書きかけを消す
 *
 * @param dir バックアップのディレクトリ
 * @param now 現在時刻
 * @param options 残す世代の指定
 * @returns 残したもの・消したもの
 */
export async function rotateBackups(
  dir: string,
  now: Date,
  options: RotationOptions,
): Promise<RotationResult> {
  const { entries, partials } = await listBackups(dir);
  const plan = planBackupRotation(entries, now, options);
  await removeBackups(dir, plan.remove);
  const stale = partials
    .filter((p) => now.getTime() - p.mtimeMs > STALE_PARTIAL_MS)
    .map((p) => p.name);
  await removeBackups(dir, stale);
  return { kept: plan.keep, removed: plan.remove, partialsRemoved: stale };
}

/**
 * バックアップから戻す。現在の内容は、バックアップの時点の内容に置き換わる。1つのトランザクションで行うので、
 * 失敗すれば何も変わらない。呼び出し側が、DBを使っているweb・workerを止めてから呼ぶ。
 *
 * @param input 戻し方の指定
 * @throws 失敗したとき、{@link BackupError}
 */
export async function restoreBackup(input: {
  /** バックアップのディレクトリ */
  dir: string;
  /** 戻すバックアップのファイル名 */
  name: string;
  /** DBの接続URL */
  databaseUrl: string;
  /** pg_dump・pg_restoreのパス */
  tools: PgTools;
  /** 中断のシグナル */
  signal?: AbortSignal;
}): Promise<void> {
  const { tools } = input;
  if (tools.pgRestore === null) {
    throw new BackupError(
      'tool_missing',
      'pg_restoreが見つからない（イメージにpostgresql-clientを入れる）',
    );
  }
  if (parseBackupName(input.name) === null) {
    throw new BackupError('not_found', `バックアップの名前の形ではない：${input.name}`);
  }
  const path = join(input.dir, input.name);
  let info: Stats;
  try {
    info = await stat(path);
  } catch {
    throw new BackupError('not_found', `バックアップがない：${input.name}`);
  }
  if (!info.isFile()) throw new BackupError('not_found', `バックアップがない：${input.name}`);

  const env = pgConnectionEnv(input.databaseUrl);
  const result = await run({
    command: tools.pgRestore,
    args: [
      '--clean',
      '--if-exists',
      '--no-owner',
      '--no-acl',
      '--single-transaction',
      '--exit-on-error',
      `--dbname=${env.PGDATABASE ?? ''}`,
      path,
    ],
    env,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    timeoutMs: 60 * 60_000,
  });
  if (result.exitCode !== 0) {
    throw new BackupError(
      'restore',
      `pg_restoreが失敗した（終了コード${result.exitCode}）。何も変わっていない：${result.stderrTail
        .trim()
        .split('\n')
        .slice(-3)
        .join(' / ')}`,
    );
  }
}
