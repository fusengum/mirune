/**
 * 書き出し先（NASなど）に触る子プロセス。応答しないNASで戻らない呼び出しを、workerの本体に持ち込まないために分ける。
 *
 * `node export-child.mjs`で起動し、依頼のJSONを標準入力で受け（件数が多いと引数の長さの上限を超えるため）、
 * 標準出力へ1行1つのJSON（`progress`、`result`、`error`）を返す。
 * SIGTERMを受けると、コピーを打ち切って作業用のファイルを削除する。nodeがTypeScriptのまま実行できるように（試験）、
 * ほかのパッケージは読み込まない。
 *
 * @see docs/design/export.md §6.3
 * @module
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import {
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { type Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { text } from 'node:stream/consumers';
import { paced } from './paced.ts';

/** 目印のファイル名（`@mirune/shared/domain`の`EXPORT_MARKER_FILE`と同じ） */
const MARKER_FILE = '.mirune-export';
/** 作業用のファイル名の前置き（同じく`EXPORT_PARTIAL_PREFIX`） */
const PARTIAL_PREFIX = '.mirune-partial-';
/** 進み具合を知らせる間隔（ミリ秒） */
const PROGRESS_EVERY_MS = 1_000;

/** 目印に書いてある内容 */
export interface ExportMarker {
  installId: string;
  target: string;
}

/** 子プロセスへの依頼 */
export type ExportChildRequest =
  | { op: 'list'; root: string }
  | { op: 'check'; root: string; dir: string }
  | { op: 'mark'; dir: string; marker: ExportMarker }
  | { op: 'clean'; dir: string; marker: ExportMarker; keep: number[] }
  | { op: 'stat'; dir: string; marker: ExportMarker; paths: string[] }
  | {
      op: 'copy';
      dir: string;
      marker: ExportMarker;
      source: string;
      /** 使用できる名前の候補（先頭から順に試す） */
      candidates: string[];
      fileId: number;
      bytesPerSec: number;
      marginBytes: number;
    };

/** 子プロセスの失敗の種類。これ以外（EIOなど）は`io` */
export type ExportChildErrorCode =
  'marker' | 'full' | 'source_gone' | 'source_changed' | 'verify' | 'cancelled' | 'io';

/** 読み直しの読み方。キャッシュを通さない（`O_DIRECT`）か、そのファイルのキャッシュを捨ててから読むか */
export type ExportVerifyMode = 'direct' | 'nocache';

class Failure extends Error {
  code: ExportChildErrorCode;
  constructor(code: ExportChildErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const emit = (line: object): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

const statOrNull = (path: string) =>
  stat(path).catch((error: unknown) => {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  });

async function readMarker(dir: string): Promise<ExportMarker | null> {
  let text: string;
  try {
    text = await readFile(join(dir, MARKER_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const values = new Map(
    text.split('\n').map((line) => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1).trim()] as const;
    }),
  );
  if (values.get('mirune_export') !== '1') return null;
  return { installId: values.get('install_id') ?? '', target: values.get('target') ?? '' };
}

/**
 * 目印が、この書き出し先のものであることを確かめる。
 *
 * @param dir 書き出し先のフォルダー
 * @param expected 期待する目印
 */
async function requireMarker(dir: string, expected: ExportMarker): Promise<void> {
  const found = await readMarker(dir);
  if (found?.target !== expected.target || found.installId !== expected.installId) {
    throw new Failure('marker', '書き出し先の目印がない');
  }
}

async function freeAndTotal(dir: string): Promise<{ free: number; total: number }> {
  const stats = await statfs(dir);
  return { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize };
}

/**
 * `dd`を、出力を捨てて動かす。標準エラーは親へ流す。固まった`dd`が残っている間、親がこの子の終了を
 * 待てるようにするため。
 *
 * @param args `dd`の引数
 * @param signal 打ち切り
 * @returns 終了コード
 */
async function dd(args: string[], signal: AbortSignal): Promise<number | null> {
  const child = spawn('dd', args, { stdio: ['ignore', 'ignore', 'inherit'], signal });
  const [code] = (await once(child, 'close')) as [number | null];
  return code;
}

/**
 * 流れを最後まで読んで、SHA-256を返す。
 *
 * @param input 読む流れ
 * @param bytesPerSec 速さの上限（0は上限なし）
 * @param signal 打ち切り
 * @param onBytes 読んだ累計のバイト数を受ける関数
 * @returns 16進のSHA-256と、読んだ大きさ
 */
async function digest(
  input: Readable,
  bytesPerSec: number,
  signal: AbortSignal,
  onBytes: (bytes: number) => void,
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      onBytes(bytes);
      callback();
    },
  });
  if (bytesPerSec > 0) await pipeline(input, paced(bytesPerSec), sink, { signal });
  else await pipeline(input, sink, { signal });
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * 書き出し先のファイルを、手元のキャッシュを通さずに読み直す。
 *
 * @param path 読むファイル
 * @param bytesPerSec 速さの上限（0は上限なし）
 * @param signal 打ち切り
 * @param onBytes 読んだ累計のバイト数を受ける関数
 * @returns SHA-256、大きさ、読み方
 */
async function readBack(
  path: string,
  bytesPerSec: number,
  signal: AbortSignal,
  onBytes: (bytes: number) => void,
): Promise<{ sha256: string; bytes: number; mode: ExportVerifyMode }> {
  const from = [`if=${path}`, 'status=none'];
  const probe = [...from, 'iflag=direct', 'bs=1M', 'count=1', 'of=/dev/null'];
  const mode: ExportVerifyMode = (await dd(probe, signal)) === 0 ? 'direct' : 'nocache';
  if (mode === 'nocache' && (await dd([...from, 'iflag=nocache', 'count=0'], signal)) !== 0) {
    throw new Failure('io', '書き出し先のキャッシュを捨てられない');
  }
  const child = spawn('dd', [...from, 'bs=1M', ...(mode === 'direct' ? ['iflag=direct'] : [])], {
    stdio: ['ignore', 'pipe', 'inherit'],
    signal,
  });
  const closed = once(child, 'close').then(
    ([code]) => code as number | null,
    () => null,
  );
  const read = await digest(child.stdout, bytesPerSec, signal, onBytes);
  if ((await closed) !== 0) throw new Failure('io', '書き出し先を読み直せない');
  return { ...read, mode };
}

async function copy(
  request: Extract<ExportChildRequest, { op: 'copy' }>,
  signal: AbortSignal,
): Promise<object> {
  const { dir, marker, source, candidates, fileId } = request;
  await requireMarker(dir, marker);
  const handle = await open(source, 'r').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Failure('source_gone', '元のファイルがない');
    }
    throw error;
  });
  const partial = join(dir, `${PARTIAL_PREFIX}${fileId}`);
  try {
    const before = await handle.stat();
    let reportedAt = 0;
    // 前半はコピー（または元の読み込み）、後半は読み直し
    const report = (half: 0 | 50, bytes: number) => {
      const now = Date.now();
      if (now - reportedAt < PROGRESS_EVERY_MS) return;
      reportedAt = now;
      emit({
        type: 'progress',
        percent: half + Math.floor((bytes / Math.max(before.size, 1)) * 50),
      });
    };
    let sourceSha: string | null = null;
    const root = await realpath(dir);
    let relPath: string | null = null;
    for (const candidate of candidates) {
      const dest = resolve(root, candidate);
      if (!dest.startsWith(`${root}${sep}`)) throw new Failure('io', '書き出し先の外を指す名前');
      const found = await statOrNull(dest);
      // 同じ名前で中身も同じファイルは、書き出し済みとする
      if (found?.isFile() === true && found.size === before.size) {
        sourceSha ??= (
          await digest(
            handle.createReadStream({ autoClose: false, start: 0 }),
            request.bytesPerSec,
            signal,
            (bytes) => {
              report(0, bytes);
            },
          )
        ).sha256;
        const existing = await readBack(dest, request.bytesPerSec, signal, (bytes) => {
          report(50, bytes);
        });
        if (existing.sha256 === sourceSha) {
          return {
            relPath: candidate,
            sizeBytes: before.size,
            sha256: sourceSha,
            verifyMode: existing.mode,
          };
        }
      }
      if (found === null) {
        relPath = candidate;
        break;
      }
    }
    if (relPath === null) throw new Failure('io', '使用できる名前がない');
    if ((await freeAndTotal(dir)).free < before.size + request.marginBytes) {
      throw new Failure('full', '書き出し先の空きが足りない');
    }
    const dest = resolve(root, relPath);
    await mkdir(dirname(dest), { recursive: true });
    const parent = await realpath(dirname(dest));
    if (parent !== root && !parent.startsWith(`${root}${sep}`)) {
      throw new Failure('io', '書き出し先の外を指すフォルダー');
    }

    const hash = createHash('sha256');
    let written = 0;
    const tally = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        written += chunk.length;
        report(0, written);
        callback(null, chunk);
      },
    });
    const input = handle.createReadStream({ autoClose: false, start: 0 });
    const output = createWriteStream(partial);
    if (request.bytesPerSec > 0) {
      await pipeline(input, paced(request.bytesPerSec), tally, output, { signal });
    } else {
      await pipeline(input, tally, output, { signal });
    }
    const flushed = await open(partial, 'r+');
    try {
      await flushed.sync();
    } finally {
      await flushed.close();
    }
    const onDisk = (await stat(partial)).size;
    if (onDisk !== before.size || written !== before.size) {
      throw new Failure('source_changed', `コピーの大きさが合わない（${onDisk} / ${before.size}）`);
    }
    // 途中で削除された元は、開いたファイルから最後まで読めているので、大きさの確認のみでよい
    const after = await statOrNull(source);
    if (after !== null && (after.size !== before.size || after.mtimeMs !== before.mtimeMs)) {
      throw new Failure('source_changed', '元のファイルが途中で変わった');
    }
    const sha256 = hash.digest('hex');
    const readAgain = await readBack(partial, request.bytesPerSec, signal, (bytes) => {
      report(50, bytes);
    });
    if (readAgain.sha256 !== sha256 || readAgain.bytes !== before.size) {
      throw new Failure('verify', 'EXPORT_VERIFY_MISMATCH: 読み直した内容が元と合わない');
    }
    await requireMarker(dir, marker);
    if ((await statOrNull(dest)) !== null) {
      throw new Failure('source_changed', '同じ名前のファイルができた');
    }
    signal.throwIfAborted();
    await rename(partial, dest);
    // ディレクトリのfsyncを受け付けない書き出し先（SMBの一部）があるので、失敗は無視する
    const folder = await open(dirname(dest), 'r');
    await folder
      .sync()
      .catch(() => undefined)
      .finally(() => folder.close());
    return { relPath, sizeBytes: before.size, sha256, verifyMode: readAgain.mode };
  } catch (error) {
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function run(request: ExportChildRequest, signal: AbortSignal): Promise<object> {
  switch (request.op) {
    case 'list': {
      const entries = await readdir(request.root, { withFileTypes: true });
      return {
        dirs: entries
          .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
          .map((entry) => entry.name)
          .sort(),
      };
    }
    case 'check': {
      const root = await stat(request.root);
      const found = await statOrNull(request.dir);
      if (found?.isDirectory() !== true) return { exists: false };
      return {
        exists: true,
        marker: await readMarker(request.dir),
        sameFs: found.dev === root.dev,
        ...(await freeAndTotal(request.dir)),
      };
    }
    case 'mark': {
      const { installId, target } = request.marker;
      await writeFile(
        join(request.dir, MARKER_FILE),
        `mirune_export=1\ninstall_id=${installId}\ntarget=${target}\ncreated=${new Date().toISOString()}\n`,
      );
      return {};
    }
    case 'clean': {
      await requireMarker(request.dir, request.marker);
      let removed = 0;
      for (const name of await readdir(request.dir)) {
        if (!name.startsWith(PARTIAL_PREFIX)) continue;
        if (request.keep.includes(Number(name.slice(PARTIAL_PREFIX.length)))) continue;
        await rm(join(request.dir, name), { force: true });
        removed += 1;
      }
      return { removed };
    }
    case 'stat': {
      await requireMarker(request.dir, request.marker);
      const sizes: (number | null)[] = [];
      let reportedAt = 0;
      for (const path of request.paths) {
        signal.throwIfAborted();
        const found = await statOrNull(join(request.dir, path));
        sizes.push(found?.isFile() === true ? found.size : null);
        if (Date.now() - reportedAt >= PROGRESS_EVERY_MS) {
          reportedAt = Date.now();
          emit({
            type: 'progress',
            percent: Math.floor((sizes.length / request.paths.length) * 100),
          });
        }
      }
      // 途中で外れたマウントを「ファイルが消えた」と見なさないよう、終わりにも確かめる
      await requireMarker(request.dir, request.marker);
      return { sizes };
    }
    case 'copy':
      return copy(request, signal);
  }
}

const stopper = new AbortController();
process.on('SIGTERM', () => {
  stopper.abort();
});
try {
  const request = JSON.parse(await text(process.stdin)) as ExportChildRequest;
  emit({ type: 'result', result: await run(request, stopper.signal) });
} catch (error) {
  const code = stopper.signal.aborted ? 'cancelled' : error instanceof Failure ? error.code : 'io';
  emit({ type: 'error', code, message: error instanceof Error ? error.message : String(error) });
}
