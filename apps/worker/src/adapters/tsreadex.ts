/**
 * tsreadex（xtne6f/tsreadex、MIT）のアダプタ。放送画質の再生で、記録をffmpegに流す前に通す。
 *
 * 呼び出す外部コマンド：tsreadex。
 * 番組の切れ目でPMTの版が変わってESが増減しても、ffmpegから見たESの構成を一定に保つ：
 *  - 局を1つに絞り（PATの先頭）、PIDを固定する（映像0x100、主音声0x110、副音声0x111、字幕0x130）
 *  - 主音声がなければ無音を補い、副音声がなければ主音声をコピーする（`-map 0:a:1`がいつも当たる）
 *  - 字幕のESがなくてもPMTに補い、字幕の中身が来ない間は表示しない字幕を5秒ごとに入れる（`-map 0:s:0`がいつも当たり、
 *    ffmpegが字幕を待って止まらない）
 *  - 文字スーパーは取り除く（`0:s:0`が文字スーパーに当たらないように）。再生に要らない番組情報（EIT）も除く
 * 副音声のESは、PMTのcomponent_tagが0x11のもののみ（放送の取り決め）。3本目以降の音声は通らない。
 *
 * @see docs/design/playback.md §9.13
 * @module
 */
import { open, rename, rm } from 'node:fs/promises';
import type { Writable } from 'node:stream';
import { type RunResult, run } from './process/run';

/** 除くPID：EIT（0x12）と、地デジのEIT（0x26、0x27）。KonomiTVと同じ */
const EXCLUDED_PIDS = '18/38/39';

/** 放送画質の再生でtsreadexに渡す引数。ESの構成を一定にする */
export const TSREADEX_ARGS: readonly string[] = [
  ...['-x', EXCLUDED_PIDS],
  // PATの先頭の局（全録の記録は1局だけ）
  ...['-n', '-1'],
  // 主音声：なければ無音を補う
  ...['-a', '1'],
  // 副音声：なければ主音声をコピーする
  ...['-b', '3'],
  // 字幕：なければPMTに補い（1）、中身が来ない間は表示しない字幕を入れる（+4）
  ...['-c', '5'],
  // 文字スーパー：取り除く
  ...['-u', '2'],
  '-',
];

/** {@link pipeThroughTsreadex}の設定 */
export interface TsreadexPipeOptions {
  /** tsreadexのコマンド（パス） */
  tsreadex: string;
  /** tsreadexの出力を書く先（ffmpegの標準入力）。tsreadexが終われば閉じる */
  out: Writable;
  /** tsreadexの標準入力を受け取る。閉じる（end）のは受け取った側 */
  onStdin: (stdin: Writable) => void;
  /** 止めるシグナル */
  signal: AbortSignal;
}

/**
 * 書き込み先が受け取るまで待つ
 *
 * @param out 書き込み先
 * @param chunk 書くデータ
 * @returns 書き込み先が受け取ったら解決するPromise
 * @throws 先が閉じているとき（tsreadexを止める）
 */
function writeTo(out: Writable, chunk: Buffer): Promise<void> {
  if (out.destroyed || out.writableEnded) {
    return Promise.reject(new Error('tsreadexの出力先が閉じている'));
  }
  if (out.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      out.off('drain', onDrain);
      out.off('close', onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('tsreadexの出力先が閉じた'));
    };
    out.on('drain', onDrain);
    out.on('close', onClose);
  });
}

/**
 * tsreadexを起こし、受け取った入力を通してoutへ流す。終わる（止められる）まで待つ
 *
 * @param options コマンド、出力先、入力を受け取る関数、止めるシグナル
 * @returns tsreadexの実行結果
 * @throws 起こせなかったとき、出力先が先に閉じたとき（tsreadexを止める）
 */
export async function pipeThroughTsreadex(options: TsreadexPipeOptions): Promise<RunResult> {
  const { out } = options;
  try {
    return await run({
      command: options.tsreadex,
      args: TSREADEX_ARGS,
      signal: options.signal,
      timeoutMs: 24 * 3_600_000,
      onStdin: options.onStdin,
      onStdout: (chunk) => writeTo(out, chunk),
    });
  } finally {
    if (!out.destroyed) out.end();
  }
}

/**
 * 変換済みのファイルから、指定したPIDのパケットを除く（`-x`）。PMTは書き換わらず、ほかのパケットは元のまま通る。
 * 一時のファイルに書いてから置き換える。失敗したら元のファイルは変わらない
 *
 * @see docs/design/data-broadcast-setting.md
 * @param options `tsreadex`はコマンド、`file`は対象のファイル、`pids`は除くPID、`signal`は中断、`logFile`は標準エラーの書き出し先
 * @throws tsreadexが失敗したとき（終了コードが0でない）
 */
export async function excludePidsInPlace(options: {
  tsreadex: string;
  file: string;
  pids: readonly number[];
  signal?: AbortSignal;
  logFile?: string;
}): Promise<void> {
  const tmp = `${options.file}.nodata`;
  const handle = await open(tmp, 'w');
  try {
    const result = await run({
      command: options.tsreadex,
      args: ['-x', options.pids.join('/'), options.file],
      timeoutMs: 3_600_000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.logFile === undefined ? {} : { logFile: options.logFile }),
      onStdout: async (chunk) => {
        await handle.write(chunk);
      },
    });
    if (result.exitCode !== 0) {
      throw new Error(`tsreadexが失敗した（終了コード${result.exitCode}）：${result.stderrTail}`);
    }
    await handle.close();
    await rename(tmp, options.file);
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(tmp, { force: true });
    throw error;
  }
}
