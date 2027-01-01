/**
 * 書き出し先（NASなど）に触る処理のアダプタ。読み書きはすべて子プロセス（`export-child.ts`）で行い、
 * 応答がなければ打ち切る。終了しない子が残っている書き出し先には、新しい子を作らない。
 *
 * 子はCPUの優先度を下げて動かす（`nice`。SHA-256の計算で全録と取り合わない）。全録の書き込みが遅れている印がある間は、
 * コピー中の子を一時停止（`SIGSTOP`）し、印が消えたら続ける（`SIGCONT`）。止めている間は、応答の打ち切りを数えない。
 *
 * @see docs/design/export.md §6.3
 * @module
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { setPriority } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type {
  ExportChildErrorCode,
  ExportChildRequest,
  ExportMarker,
  ExportVerifyMode,
} from './export-child.ts';

export type { ExportMarker };

/** 子のスクリプト。まとめたあとは`dist`の中で隣にある */
const CHILD_SCRIPT = fileURLToPath(
  new URL(
    import.meta.url.endsWith('.ts') ? './export-child.ts' : './export-child.mjs',
    import.meta.url,
  ),
);

/** 確認の類を打ち切るまで（ミリ秒） */
const CHECK_TIMEOUT_MS = 30_000;
/** コピーが何も進まないまま打ち切るまで（ミリ秒） */
const IDLE_TIMEOUT_MS = 5 * 60_000;
/** 打ち切った子が終了するのを待つ時間（ミリ秒） */
const KILL_GRACE_MS = 10_000;
/** 全録の書き込みが遅れている印を見に行く間隔（ミリ秒） */
const HOLD_POLL_MS = 1_000;
/** 子のCPUの優先度（`nice`の値。大きいほど譲る） */
const CHILD_NICE = 10;

/** 打ち切っても終了しない子。書き出し先（フォルダー名）ごとに1つまで */
const stuck = new Map<string, ChildProcess>();

/** 書き出し先の失敗 */
export class ExportTargetError extends Error {
  /**
   * @param code 失敗の種類。`timeout`は打ち切り
   * @param message 内部の記録用の説明
   */
  constructor(
    readonly code: ExportChildErrorCode | 'timeout',
    message: string,
  ) {
    super(message);
    this.name = 'ExportTargetError';
  }
}

/** 書き出し先のフォルダーの確認の結果 */
export type ExportDirStatus =
  | { exists: false }
  | {
      exists: true;
      /** 目印。なければnull */
      marker: ExportMarker | null;
      /** 置き場所と同じファイルシステムにある（何もマウントされていない） */
      sameFs: boolean;
      free: number;
      total: number;
    };

/** コピーの結果 */
export interface ExportCopyResult {
  relPath: string;
  sizeBytes: number;
  /** 元のSHA-256。書き出し先を読み直して、合うことを確かめた値 */
  sha256: string;
  verifyMode: ExportVerifyMode;
}

/** 書き出し先に触る操作。`dir`は置き場所の直下のフォルダー名 */
export interface ExportTargets {
  /** 置き場所の直下のフォルダーの名前の一覧 */
  list: () => Promise<string[]>;
  check: (dir: string) => Promise<ExportDirStatus>;
  mark: (dir: string, marker: ExportMarker) => Promise<void>;
  /** `keep`にない作業用のファイルを削除して、削除した数を返す */
  clean: (dir: string, marker: ExportMarker, keep: number[]) => Promise<number>;
  /** 相対パスごとの大きさ（ファイルがなければnull）。目印がなければ失敗する */
  sizes: (dir: string, marker: ExportMarker, paths: string[]) => Promise<(number | null)[]>;
  copy: (input: {
    dir: string;
    marker: ExportMarker;
    source: string;
    candidates: string[];
    fileId: number;
    bytesPerSec: number;
    marginBytes: number;
    signal?: AbortSignal;
    onProgress?: (percent: number) => void;
    /** 全録の書き込みが遅れている印があるか。ある間は、子を一時停止する */
    isHeld?: () => Promise<boolean>;
    /** 一時停止した（true）・続けた（false）ときに呼ぶ */
    onHold?: (held: boolean) => void;
  }) => Promise<ExportCopyResult>;
}

/**
 * 書き出し先に触るアダプタを作る。
 *
 * @param options 書き出し用の置き場所と、打ち切りの時間・印を見に行く間隔（試験で短くする）
 * @returns 書き出し先の操作
 */
export function createExportTargets(options: {
  exportDir: string;
  checkTimeoutMs?: number;
  idleTimeoutMs?: number;
  killGraceMs?: number;
  holdPollMs?: number;
  script?: string;
}): ExportTargets {
  const checkTimeout = options.checkTimeoutMs ?? CHECK_TIMEOUT_MS;
  const idleTimeout = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const killGrace = options.killGraceMs ?? KILL_GRACE_MS;
  const holdPoll = options.holdPollMs ?? HOLD_POLL_MS;
  const script = options.script ?? CHILD_SCRIPT;

  const pathOf = (dir: string): string => {
    if (dir === '' || dir === '.' || dir === '..' || dir.includes('/') || dir.includes('\0')) {
      throw new ExportTargetError('io', `書き出し先のフォルダー名が正しくない: ${dir}`);
    }
    return join(options.exportDir, dir);
  };

  const run = <T>(
    key: string,
    request: ExportChildRequest,
    extra: {
      signal?: AbortSignal;
      onProgress?: (percent: number) => void;
      isHeld?: () => Promise<boolean>;
      onHold?: (held: boolean) => void;
    } = {},
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (stuck.has(key)) {
        reject(new ExportTargetError('timeout', '前の処理が終了していない'));
        return;
      }
      if (extra.signal?.aborted === true) {
        reject(new ExportTargetError('cancelled', '取り消した'));
        return;
      }
      const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
      if (child.pid !== undefined) {
        try {
          // 子が起こす`dd`も、この優先度を受け継ぐ
          setPriority(child.pid, CHILD_NICE);
        } catch {
          // 優先度を下げられなくても、コピーはできる
        }
      }
      // 標準エラーは読み捨てる。子が起こした`dd`も持つので、`close`は`dd`の終了も待つ
      child.stderr.resume();
      child.stdin.on('error', () => undefined);
      child.stdin.end(JSON.stringify(request));
      let outcome: { ok: true; value: T } | { ok: false; error: ExportTargetError } | null = null;
      let killTimer: NodeJS.Timeout | undefined;
      let settled = false;
      // 全録の書き込みが遅れているので、子を一時停止している
      let held = false;
      let holdTimer: NodeJS.Timeout | undefined;
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(killTimer);
        clearInterval(holdTimer);
        extra.signal?.removeEventListener('abort', onAbort);
        if (outcome?.ok === true) resolve(outcome.value);
        else
          reject(outcome?.error ?? new ExportTargetError('io', '子プロセスが応答せずに終了した'));
      };
      // 終了を頼み、終了しなければ強制終了する。それでも残る子は覚えておき、手放す
      const stop = (error: ExportTargetError) => {
        outcome ??= { ok: false, error };
        clearInterval(holdTimer);
        // 一時停止した子は、続けさせないとSIGTERMを受け取れない
        if (held) {
          held = false;
          child.kill('SIGCONT');
        }
        child.kill('SIGTERM');
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
          killTimer = setTimeout(() => {
            stuck.set(key, child);
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
            settle();
          }, killGrace);
        }, killGrace);
      };
      const timedOut = () => {
        stop(new ExportTargetError('timeout', '書き出し先が応答しない'));
      };
      const long = request.op === 'copy' || request.op === 'stat';
      let timer = setTimeout(timedOut, long ? idleTimeout : checkTimeout);
      const onAbort = () => {
        clearTimeout(timer);
        stop(new ExportTargetError('cancelled', '取り消した'));
      };
      extra.signal?.addEventListener('abort', onAbort, { once: true });
      const isHeld = extra.isHeld;
      if (isHeld !== undefined) {
        holdTimer = setInterval(() => {
          void isHeld()
            .then((flag) => {
              if (settled || outcome !== null || flag === held) return;
              held = flag;
              if (flag) {
                // 止めている間は、進まないことを打ち切りに数えない
                clearTimeout(timer);
                child.kill('SIGSTOP');
              } else {
                child.kill('SIGCONT');
                timer = setTimeout(timedOut, idleTimeout);
              }
              extra.onHold?.(flag);
            })
            .catch(() => undefined);
        }, holdPoll);
      }
      createInterface({ input: child.stdout }).on('line', (line) => {
        const message = JSON.parse(line) as
          | { type: 'progress'; percent: number }
          | { type: 'result'; result: T }
          | { type: 'error'; code: ExportChildErrorCode; message: string };
        if (message.type === 'progress') {
          if (outcome !== null || held) return;
          clearTimeout(timer);
          timer = setTimeout(timedOut, idleTimeout);
          extra.onProgress?.(message.percent);
        } else if (message.type === 'result') {
          // 打ち切りを頼んだあとでも、子が書き終えていれば、その結果を使う
          outcome = { ok: true, value: message.result };
        } else {
          outcome ??= { ok: false, error: new ExportTargetError(message.code, message.message) };
        }
      });
      child.on('error', (error) => {
        outcome ??= { ok: false, error: new ExportTargetError('io', error.message) };
        settle();
      });
      child.on('close', () => {
        if (stuck.get(key) === child) stuck.delete(key);
        settle();
      });
    });

  return {
    list: async () =>
      (await run<{ dirs: string[] }>('', { op: 'list', root: options.exportDir })).dirs,
    check: async (dir) =>
      run<ExportDirStatus>(dir, { op: 'check', root: options.exportDir, dir: pathOf(dir) }),
    mark: async (dir, marker) => {
      await run(dir, { op: 'mark', dir: pathOf(dir), marker });
    },
    clean: async (dir, marker, keep) =>
      (await run<{ removed: number }>(dir, { op: 'clean', dir: pathOf(dir), marker, keep }))
        .removed,
    sizes: async (dir, marker, paths) =>
      (
        await run<{ sizes: (number | null)[] }>(dir, {
          op: 'stat',
          dir: pathOf(dir),
          marker,
          paths,
        })
      ).sizes,
    copy: async ({ dir, signal, onProgress, isHeld, onHold, ...rest }) =>
      run<ExportCopyResult>(
        dir,
        { op: 'copy', dir: pathOf(dir), ...rest },
        {
          ...(signal === undefined ? {} : { signal }),
          ...(onProgress === undefined ? {} : { onProgress }),
          ...(isHeld === undefined ? {} : { isHeld }),
          ...(onHold === undefined ? {} : { onHold }),
        },
      ),
  };
}
