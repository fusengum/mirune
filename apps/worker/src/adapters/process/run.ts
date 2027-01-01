/**
 * 外部コマンドを起こして終わるまで待つ共通の部品。
 *
 * 外部コマンドの呼び出しはすべてここを通す（起動はexeca）。コマンド自体は呼び出す側が決める。
 * 引数は配列で渡し、シェルの文字列を組まない。
 *
 * @module
 */
import { execa } from 'execa';
import { type WriteStream, createWriteStream } from 'node:fs';
import type { Writable } from 'node:stream';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/** 失敗したときに残す、標準エラーの末尾の長さ */
const TAIL_BYTES = 8 * 1024;
/** 標準出力を文字列で受け取るときの上限（バイト） */
const CAPTURE_LIMIT = 32 * 1024 * 1024;
/** 改行の来ない標準エラーの行を貯める上限。超えた分は行の先頭から捨てる */
const MAX_LINE_BYTES = 64 * 1024;

/** {@link run}に渡す設定 */
export interface RunOptions {
  /** 実行するコマンド（パス） */
  command: string;
  /** 引数は配列だけ（シェルの文字列を組まない） */
  args: readonly string[];
  /** 作業領域。省略時は呼び出し元と同じ */
  cwd?: string;
  /** 追加する環境変数。`undefined`の値は設定しない */
  env?: Record<string, string | undefined>;
  /** 全体の時間切れ（ミリ秒）。省略時は時間切れなし */
  timeoutMs?: number;
  /**
   * 標準出力・標準エラーに何も出ない時間の上限（ミリ秒）。超えたら時間切れにする。かかる時間がマシンの速さで大きく変わる
   * ツール（変換など）は、全体の時間ではなくこちらで停止を検出する
   */
  idleTimeoutMs?: number;
  /** 中断のシグナル */
  signal?: AbortSignal;
  /** signalで止めるシグナルを送ってから、終わらなければ強制的に終わらせるまでの間（ミリ秒）。既定はKILL_GRACE_MS */
  killGraceMs?: number;
  /** 設定すると、実行した行と標準出力・標準エラーをそのままこのファイルに追記する */
  logFile?: string;
  /** 標準出力を文字列で受け取る（ffprobeのJSONなど）。上限は32MB */
  captureStdout?: boolean;
  /**
   * 標準出力をそのまま受け取る（ffmpegの生の画素など）。設定すると、標準出力はログにも文字列にも入れない。
   * 1つずつ順に呼び、Promiseを返すと解決するまで次を渡さない（その間は読み取りも止め、溜め込まない）。
   * 失敗したら（拒否されたら）コマンドを止め、その失敗を投げる
   */
  onStdout?: (chunk: Buffer) => void | Promise<void>;
  /** 標準エラーを行ごとに受け取る（\rも改行として扱う。NVEncCの進み具合） */
  onStderrLine?: (line: string) => void;
  /**
   * 標準入力を受け取る。設定すると標準入力をパイプにして、起動直後に呼ぶ。閉じる（end）のは受け取った側。
   * 相手が先に終わったときの書き込みの失敗（EPIPE）はここで握りつぶす（終了コードで分かる）
   */
  onStdin?: (stdin: Writable) => void;
}

/** {@link run}の結果 */
export interface RunResult {
  /** 終了コード。シグナルで終わったときはnull */
  exitCode: number | null;
  /** 終わらせたシグナル。自分で終わったときはnull */
  signal: NodeJS.Signals | null;
  /** 時間切れ（`timeoutMs`または`idleTimeoutMs`）で止めたか */
  timedOut: boolean;
  /** 実行にかかった時間（ミリ秒） */
  durationMs: number;
  /** 標準出力。`captureStdout`が真のときのみ入り、ほかは空文字列 */
  stdout: string;
  /** 標準エラーの末尾 */
  stderrTail: string;
}

/** 止まった理由を示す行の見つけ方（NVEncC / ffmpegのERROR、failed to、Error in reader、Break in taskなど） */
const REASON_LINE = /\bERROR\b|\bfailed to\b|Error in reader|Break in task|Invalid data/i;
/** 抜粋に入れる、止まった理由の行の最大数 */
const REASON_LINES_MAX = 5;
/** 抜粋の1行の最大の文字数 */
const LINE_MAX = 300;
/** 抜粋に入れる、末尾の行数 */
const TAIL_LINES = 5;

/**
 * 失敗の文に添える標準エラーの抜粋：止まった理由の行（最大5）を先に、続けて末尾の5行（統計の行など）。
 * 末尾の統計の行だけだと、`ERROR`や`failed to`の行が入らず原因が読めないため。重複は除き、長い行は切る
 *
 * @param stderrTail 標準エラーの末尾
 * @returns 改行で区切った抜粋
 */
export function summarizeStderr(stderrTail: string): string {
  const lines = stderrTail
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const reasons = lines.filter((line) => REASON_LINE.test(line)).slice(-REASON_LINES_MAX);
  const picked: string[] = [];
  for (const line of [...reasons, ...lines.slice(-TAIL_LINES)]) {
    const text = line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line;
    if (!picked.includes(text)) picked.push(text);
  }
  return picked.join('\n');
}

/** 外部コマンドが終了コード0以外で終わった（{@link runChecked}が投げる） */
export class CommandError extends Error {
  /**
   * @param command 実行したコマンド
   * @param result 実行の結果
   */
  constructor(
    readonly command: string,
    readonly result: RunResult,
  ) {
    const how = result.timedOut
      ? '時間切れ'
      : result.signal !== null
        ? `シグナル${result.signal}`
        : `終了コード${result.exitCode}`;
    super(`${command} が失敗した（${how}）\n${summarizeStderr(result.stderrTail)}`);
    this.name = 'CommandError';
  }
}

/** 止めるシグナル（SIGTERM）のあとも終わらないコマンドを、強制的に終わらせるまでの間（ミリ秒） */
export const KILL_GRACE_MS = 10_000;

/**
 * ログに書くコマンドの行のために、引数をシェルの形に引用する
 *
 * @param arg 引数
 * @returns 安全な文字だけならそのまま、ほかは単引用符で囲んだ文字列
 */
const quote = (arg: string) =>
  /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;

/**
 * 外部コマンドを起こして終わるまで待つ。終了コードが0でなくても例外にはしない（{@link runChecked}を使う）。
 * 起動・時間切れ・止めるシグナル・子孫ごとの停止はexeca。標準出力を1つずつ順に渡す仕組みと、
 * 標準エラーの末尾・行（\rも区切り）の読み取りは、execaにないので自前で持つ
 *
 * `logFile`を指定すると、実行した行と標準出力・標準エラーをそのファイルに追記する。
 *
 * @param options コマンド、引数、時間切れ、標準出力・標準入力の扱いなど
 * @returns 終了コード、標準出力、標準エラーの末尾などの結果
 * @throws 起動できなかったとき（コマンドがない、など）、`onStdout`が失敗したとき
 */
export async function run(options: RunOptions): Promise<RunResult> {
  const startedAt = Date.now();
  let log: WriteStream | undefined;
  if (options.logFile !== undefined) {
    await mkdir(dirname(options.logFile), { recursive: true });
    log = createWriteStream(options.logFile, { flags: 'a' });
    // 書けなくなっても（ディスクの満杯など）、コマンドは続ける。受け手がないとworkerごと落ちる
    log.on('error', () => {
      log = undefined;
    });
    log.write(`$ ${[options.command, ...options.args].map(quote).join(' ')}\n`);
  }

  const capture = options.captureStdout === true && options.onStdout === undefined;
  const idle = new AbortController();
  let idleTimer: NodeJS.Timeout | undefined;
  const touch = () => {
    if (options.idleTimeoutMs === undefined) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idle.abort();
    }, options.idleTimeoutMs);
  };
  touch();
  const child = execa(options.command, [...options.args], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: { ...process.env, ...options.env },
    extendEnv: false,
    stdin: options.onStdin === undefined ? 'ignore' : 'pipe',
    buffer: { stdout: capture, stderr: false },
    maxBuffer: { stdout: CAPTURE_LIMIT },
    stripFinalNewline: false,
    reject: false,
    ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    cancelSignal:
      options.signal === undefined ? idle.signal : AbortSignal.any([options.signal, idle.signal]),
    forceKillAfterDelay: options.killGraceMs ?? KILL_GRACE_MS,
    // プロセスのグループごと止める（子のffmpegなどを残さない）
    killDescendants: true,
    // 呼び出し元のworkerが終わっても、起こしたコマンドは巻き込まない
    cleanup: false,
  });

  if (options.onStdin !== undefined && child.stdin !== null) {
    child.stdin.on('error', () => undefined);
    options.onStdin(child.stdin);
  }

  let stderrTail = '';
  let pending = '';

  // 受け取る側には1つずつ順に渡す（前の分が終わるまで次を渡さない）。読み取りを止めるのは溜め込まないためで、
  // 止めたあとも1つ届くことがある（ソケットの終わりなど）ので、順番は止め方に頼らずPromiseのチェーンでつなぐ
  let stdoutChain: Promise<void> = Promise.resolve();
  let stdoutFailure: unknown = null;
  let stdoutQueued = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    touch();
    const consumer = options.onStdout;
    if (consumer !== undefined) {
      if (stdoutFailure !== null) return;
      stdoutQueued += 1;
      child.stdout.pause();
      stdoutChain = stdoutChain
        .then(async () => {
          if (stdoutFailure === null) await consumer(chunk);
        })
        .then(
          () => {
            stdoutQueued -= 1;
            if (stdoutQueued === 0) child.stdout.resume();
          },
          (error: unknown) => {
            stdoutQueued -= 1;
            stdoutFailure ??= error;
            child.stdout.resume();
            child.kill('SIGTERM');
          },
        );
      return;
    }
    log?.write(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    touch();
    log?.write(chunk);
    const text = chunk.toString('utf8');
    stderrTail = (stderrTail + text).slice(-TAIL_BYTES);
    if (options.onStderrLine !== undefined) {
      const lines = (pending + text).split(/[\r\n]+/);
      pending = (lines.pop() ?? '').slice(-MAX_LINE_BYTES);
      for (const line of lines) if (line !== '') options.onStderrLine(line);
    }
  });

  const finished = await child;
  clearTimeout(idleTimer);
  await stdoutChain;
  const closeLog = () =>
    new Promise<void>((resolve) => {
      if (log === undefined) resolve();
      else log.end(resolve);
    });
  if (stdoutFailure !== null) {
    await closeLog();
    throw stdoutFailure instanceof Error
      ? stdoutFailure
      : new Error('標準出力を受け取る側が失敗した', { cause: stdoutFailure });
  }
  // 起動できなかった（コマンドがない、など）ときは、終了コードもシグナルもなく、execaは例外にせず結果で返す
  if (
    finished.failed &&
    finished.exitCode === undefined &&
    finished.signal === undefined &&
    !finished.timedOut &&
    !finished.isCanceled
  ) {
    await closeLog();
    throw finished.cause instanceof Error ? finished.cause : new Error(finished.shortMessage);
  }
  if (pending !== '') options.onStderrLine?.(pending);
  const durationMs = Date.now() - startedAt;
  const exitCode = finished.exitCode ?? null;
  const signal = finished.signal ?? null;
  log?.write(`# 終了code=${exitCode} signal=${signal} ${durationMs}ms\n`);
  await closeLog();

  return {
    exitCode,
    signal,
    timedOut: finished.timedOut || idle.signal.aborted,
    durationMs,
    stdout: capture && typeof finished.stdout === 'string' ? finished.stdout : '',
    stderrTail,
  };
}

/**
 * {@link run}と同じだが、終了コードが0でなければ例外にする
 *
 * @param options {@link run}と同じ
 * @returns 実行の結果
 * @throws 終了コードが0でないとき、{@link CommandError}
 */
export async function runChecked(options: RunOptions): Promise<RunResult> {
  const result = await run(options);
  if (result.exitCode !== 0) throw new CommandError(options.command, result);
  return result;
}
