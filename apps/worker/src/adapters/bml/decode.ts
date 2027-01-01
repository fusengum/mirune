/**
 * データ放送をTSから抽出して、再生のセッションのファイル（data.jsonl）に書く。
 *
 * TSの解釈（PAT/PMT、DSM-CCのデータカルーセル、TOT、PCR）はweb-bmlのdecodeTS（Nodeで動く）に任せ、
 * 出てきたメッセージを「断片の時間軸の秒（t）」付きのJSON Linesにする。ブラウザは再生位置までの行を
 * web-bmlのBMLBrowserに流す。外部コマンドは呼ばない。
 *
 *   - カルーセルの重複はdecodeTSが吸収するので、番組1本で6〜12MB（TSの中のデータ放送は1GB/時）
 *   - pcrのメッセージは書かない（時刻のマーカーtに畳む。番組1本で1〜3MBを占めるため）
 *   - tはPCRと基準のPTS（fMP4の0秒にあたる）の差。基準は呼び出し側が渡すか、流れてきた最初の映像PTS
 *
 * @see docs/design/playback.md §11
 * @module
 */
import { type WriteStream, createWriteStream } from 'node:fs';
import type { Logger } from 'pino';
import { decodeTS } from 'web-bml/ts';
import { FirstVideoPts } from '@mirune/shared/playback';
import { PTS_HZ, ptsDiffSec } from '../playback/ts-time';

/** data.jsonlの1行 */
export interface DataBroadcastLine {
  /** 断片の時間軸の秒（0以上） */
  t: number;
  msg: unknown;
}

/** {@link createDataBroadcastWriter}の設定 */
export interface DataBroadcastWriterOptions {
  /** 書き出すファイル（追記する） */
  outFile: string;
  /**
   * 断片の0秒にあたるPTS（90kHz）。変換済みの`-ss`では、ファイルの先頭のPTS + 位置の秒。
   * nullなら、流れてきた最初の映像PTSを0秒とする（放送画質：ffmpegに流すのと同じバイト列を見るため）
   */
  basePts: number | null;
  /** ログの出力先 */
  log: Logger;
  /** TSの解釈（単体テストで差し替える） */
  decode?: typeof decodeTS;
}

/** TSを受けてデータ放送の行を書く書き手 */
export interface DataBroadcastWriter {
  /** TSのバイト列（188の倍数でなくてよい。途中から切ったものでもよい） */
  push(chunk: Uint8Array): void;
  /** 書き終える（ファイルを閉じる） */
  end(): Promise<void>;
  /** 書いた行数（ログ用） */
  readonly lines: number;
  /** 最後に書いた行の時刻（断片の時間軸の秒）。まだなければ0 */
  readonly latestT: number;
}

/** 基準が決まるまで溜めるTSの上限（映像のPESはすぐ来るので、ふつうは最初の数パケットで決まる） */
const BASE_SEARCH_LIMIT = 4 * 1024 * 1024;

/**
 * web-bmlのdecodeTSはPATの変化をconsole.logに出す。workerのログ（pinoのJSON）に混ぜないよう、
 * 解釈の間だけ黙らせる（同期の呼び出しなので、ほかの処理のログには影響しない）
 *
 * @param fn 黙らせて実行する同期の関数
 * @returns fnの戻り値
 */
function quietly<T>(fn: () => T): T {
  const original = console.log;
  console.log = () => undefined;
  try {
    return fn();
  } finally {
    console.log = original;
  }
}

/**
 * データ放送の書き手を作る
 *
 * @param options 出力先のファイル、基準のPTS、ログ、差し替え用のdecode
 * @returns 書き手
 */
export function createDataBroadcastWriter(
  options: DataBroadcastWriterOptions,
): DataBroadcastWriter {
  const { log } = options;
  const decode = options.decode ?? decodeTS;
  let out: WriteStream | null = createWriteStream(options.outFile, { flags: 'a' });
  out.on('error', (error) => {
    log.warn({ err: error, file: options.outFile }, 'データ放送のファイルに書けなかった');
    out = null;
  });
  let basePts = options.basePts;
  let latestPcr: number | null = null;
  let lines = 0;
  /** 基準が決まるまでに出たメッセージ（決まったらtを付けて書く） */
  const held: unknown[] = [];
  /** 基準を流れてきた最初の映像PTSで決めるとき、それを探す（同期はTSReaderが取る） */
  const firstVideo = basePts === null ? new FirstVideoPts() : null;
  let searched = 0;

  let latestT = 0;
  const write = (t: number, msg: unknown) => {
    if (out === null) return;
    const line: DataBroadcastLine = { t: Math.max(0, Math.round(t * 1000) / 1000), msg };
    out.write(`${JSON.stringify(line)}\n`);
    lines += 1;
    latestT = Math.max(latestT, line.t);
  };
  const currentT = (): number =>
    basePts === null || latestPcr === null ? 0 : ptsDiffSec(latestPcr, basePts);

  const reader = decode({
    sendCallback: (msg) => {
      if (msg.type === 'pcr') {
        latestPcr = msg.pcrBase;
        return;
      }
      if (basePts === null) {
        held.push(msg);
        return;
      }
      write(currentT(), msg);
    },
    parsePES: false,
  });

  return {
    get lines() {
      return lines;
    },
    get latestT() {
      return latestT;
    },
    push(chunk) {
      if (chunk.length === 0) return;
      if (basePts === null && firstVideo !== null && searched < BASE_SEARCH_LIMIT) {
        searched += chunk.length;
        const pts = firstVideo.push(chunk);
        if (pts !== null) {
          basePts = pts;
          log.debug({ basePts }, 'データ放送の時間軸の基準を映像のPTSに決めた');
        }
      }
      // web-bmlのdecodeTSもTSReaderで読むので、どこで区切ったバイト列でもそのまま渡せる
      quietly(() => {
        reader.push(chunk);
      });
      if (basePts !== null && held.length > 0) {
        // 基準が決まる前のメッセージは、まだ0秒のうちに出す
        const t = currentT();
        for (const msg of held.splice(0)) write(Math.min(t, 0), msg);
      }
    },
    end: () =>
      new Promise<void>((resolve) => {
        const stream = out;
        out = null;
        if (stream === null) {
          resolve();
          return;
        }
        for (const msg of held.splice(0)) {
          stream.write(`${JSON.stringify({ t: 0, msg } satisfies DataBroadcastLine)}\n`);
          lines += 1;
        }
        stream.end(() => {
          resolve();
        });
      }),
  };
}

/**
 * 変換済みの`-ss`の基準を求める。ファイルの先頭の映像PTSに位置の秒を足す（折り返しを考える）
 *
 * @param headPts ファイルの先頭の映像PTS（90kHz）
 * @param seekSec `-ss`の位置（秒）
 * @returns 断片の0秒にあたるPTS（90kHz。2^33で折り返す）
 */
export const basePtsForSeek = (headPts: number, seekSec: number): number =>
  (headPts + Math.round(seekSec * PTS_HZ)) % 2 ** 33;
