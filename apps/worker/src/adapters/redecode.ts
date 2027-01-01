/**
 * 暗号のまま録られた録画を、全録のmirakcのコンテナの復号器（B-CASカード）で解き直す。
 *
 * 復号器とカードは全録のコンテナにしかないので、状態ディレクトリ（MIRUNE_MIRAKC_A_DIR）に名前付きパイプを2本作り、
 * 要求のファイルを置いて頼む（受けるのは deploy/mirakc/redecode.sh）。録画のデータはパイプを流れるのみで、
 * 状態ディレクトリには置かない。
 *
 * 呼び出す外部コマンド：mkfifo、sh（`cat`でパイプへ書く・読む）。
 * 解けたかどうかは、ここでは決めない（呼び出し側が、出てきたファイルの大きさと暗号の残りを検査する）。
 *
 * @see docs/design/paid-channels-remote-card.md §6
 * @module
 */
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from 'pino';
import { paced } from './paced';
import { runChecked } from './process/run';

/** entrypointが受ける要求のファイル名（状態ディレクトリの直下） */
export const REDECODE_REQUEST = 'redecode';

/**
 * 復号器へ流す速さの上限（バイト毎秒）。全録の受信と同じカードを使うので、カードを占めないように抑える。
 * 抑えないと、復号器はカードの応答の速さいっぱいで鍵（ECM）を解かせ続ける（2.4GBを105秒）。
 * 8MiB/sは、地デジで放送の約4倍、BSで約2.7倍の速さで、カードへの問い合わせは多くて毎秒2回ほどになる
 */
export const REDECODE_BYTES_PER_SEC = 8 * 1024 * 1024;

/** 要求を置いてから、全録のコンテナが受ける（要求のファイルを消す）のを待つ上限。見張りは1秒ごとに見る */
const ACCEPT_TIMEOUT_MS = 30_000;

/** 解き直しの要求 */
export interface RedecodeRequest {
  /** 暗号のままの元（作業領域のファイル） */
  src: string;
  /** 解き直したものを書く先（作業領域のファイル） */
  dest: string;
  /** 中断のシグナル */
  signal?: AbortSignal | undefined;
  /** 復号器へ流したバイト数（累計） */
  onBytes?: (bytes: number) => void;
}

/**
 * 解き直す。頼めたら（復号器に通して、destを書き終えたら）true。頼めない（全録のコンテナが応えない、
 * パイプを作れない）ならfalse。途中で切れたら例外
 *
 * @param request 解き直しの要求
 * @returns 復号器に通して書き終えたらtrue、頼めなければfalse
 */
export type Redecode = (request: RedecodeRequest) => Promise<boolean>;

/** {@link createRedecoder}の設定 */
export interface RedecoderOptions {
  /** 復号器へ流す速さの上限（バイト/秒）。省略時は{@link REDECODE_BYTES_PER_SEC} */
  bytesPerSec?: number;
  /** 全録のコンテナが要求を受けるのを待つ上限（ミリ秒）。省略時は30秒 */
  acceptTimeoutMs?: number;
  log?: Logger;
}

/**
 * パスが存在するか
 *
 * @param path 調べるパス
 * @returns 存在すれば真
 */
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

/**
 * 1件を解き直す。要求のファイルとパイプは、終わったら必ず消す
 *
 * @param stateDir mirakc Aの状態ディレクトリ
 * @param request 解き直しの要求
 * @param options 解き直しの設定
 * @returns 復号器に通して書き終えたらtrue、頼めなければfalse
 */
async function redecodeOnce(
  stateDir: string,
  request: RedecodeRequest,
  options: RedecoderOptions,
): Promise<boolean> {
  request.signal?.throwIfAborted();
  const id = randomUUID();
  const input = join(stateDir, `redecode-${id}.in`);
  const output = join(stateDir, `redecode-${id}.out`);
  const requestPath = join(stateDir, REDECODE_REQUEST);
  const bytesPerSec = options.bytesPerSec ?? REDECODE_BYTES_PER_SEC;
  // 片方が失敗したら、もう片方も止める（パイプの相手を待ち続けない）
  const both = new AbortController();
  const signal =
    request.signal === undefined ? both.signal : AbortSignal.any([request.signal, both.signal]);
  try {
    try {
      await runChecked({ command: 'mkfifo', args: ['-m', '600', input, output] });
      await writeFile(`${requestPath}.${id}.tmp`, `id=${id}\n`);
      await rename(`${requestPath}.${id}.tmp`, requestPath);
    } catch (error) {
      options.log?.warn({ err: error }, '解き直しを頼めない（状態ディレクトリに書けない）');
      return false;
    }
    const deadline = Date.now() + (options.acceptTimeoutMs ?? ACCEPT_TIMEOUT_MS);
    while (await exists(requestPath)) {
      if (Date.now() >= deadline) {
        await rm(requestPath, { force: true });
        options.log?.warn('解き直しの要求に、全録の仕組みが応答しなかった');
        return false;
      }
      await sleep(200, undefined, { signal });
    }

    const size = (await stat(request.src)).size;
    // 決めた速さの3倍の時間まで待つ（短い録画でも10分）
    const timeoutMs = Math.max(600_000, (size / bytesPerSec) * 3000);
    const stopOnFailure = (error: unknown): never => {
      both.abort();
      throw error;
    };
    await Promise.all([
      runChecked({
        // 書く側は必ず書き込み専用で開く（BSDのddは出力を読み書きで開き、相手が終わっても気づかずに止まる）
        command: 'sh',
        args: ['-c', 'exec cat >"$0"', input],
        timeoutMs,
        signal,
        onStdin: (stdin) => {
          // 相手が先に終わったときの失敗は、catの終了コードで分かる
          pipeline(createReadStream(request.src), paced(bytesPerSec, request.onBytes), stdin).catch(
            () => undefined,
          );
        },
      }).catch(stopOnFailure),
      runChecked({
        command: 'sh',
        args: ['-c', 'exec cat "$0" >"$1"', output, request.dest],
        timeoutMs,
        signal,
      }).catch(stopOnFailure),
    ]);
    return true;
  } finally {
    await Promise.all(
      [input, output, `${requestPath}.${id}.tmp`].map((file) => rm(file, { force: true })),
    );
  }
}

/**
 * 解き直しの口を作る。1本ずつ動かす（全録の受信と同じカードを使うので、同時にいくつも走らせない。
 * 状態ディレクトリが見えるworkerは録画サーバーの1つなので、プロセスの中の順番待ちで足りる。全録の側も1本ずつしか受けない）
 *
 * @param stateDir mirakc Aの状態ディレクトリ
 * @param options 解き直しの設定
 * @returns 解き直しの関数
 */
export function createRedecoder(stateDir: string, options: RedecoderOptions = {}): Redecode {
  let tail: Promise<unknown> = Promise.resolve();
  return (request) => {
    const run = tail.then(() => redecodeOnce(stateDir, request, options));
    tail = run.catch(() => undefined);
    return run;
  };
}
