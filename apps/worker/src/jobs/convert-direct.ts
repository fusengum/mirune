/**
 * 直接読み：変換の元（全録のリング、残したコピー、予約のDR）を作業領域へコピーせず、そのままtsreplaceへ（FIFO経由で）流す。
 *
 * 変換のジョブ（`convert-stages.ts`）が呼ぶ。流しながら、Node側で元の検査（`TsInspector`）と大きさの計数、末尾の控えを取る。
 * 元の側の失敗は{@link DirectSourceError}にして、次の試行はコピーしてから変換する形にする。
 * 外部コマンドは呼び出さない（FIFOの先のtsreplaceは呼び出す側が起動する）。
 *
 * @see docs/design/convert-direct.md
 * @module
 */
import type { WriteStream } from 'node:fs';
import { Readable, type Writable } from 'node:stream';
import { MirakcApiError, TimeshiftLocationError } from '@mirune/shared/mirakc';
import { HttpStatusError } from '../adapters/http-download';
import { pipeline } from 'node:stream/promises';
import { isUndecodedSource } from '@mirune/shared/domain';
import { TsInspector, type TsInspection } from '../adapters/tsinspect';

/** 流れの頭として先に読む大きさ。映像の情報（フレームレートなど）と、暗号のままかの早見をここだけで決める */
export const DIRECT_HEAD_BYTES = 8 * 1024 * 1024;
/** 末尾の控え。再生時間を、流れの頭の開始時刻と末尾の終了時刻から求める（ffprobeの全体の読みと同じ求め方） */
export const DIRECT_TAIL_BYTES = 8 * 1024 * 1024;
/** 直接読みの作業領域の見積もり：元の大きさの倍率（出来上がり + 余裕）。写す形はWORK_SPACE_FACTOR（2.5） */
export const DIRECT_WORK_SPACE_FACTOR = 1.5;
/** 上書きまでの残りの最低（これに、番組の長さの2倍を足す） */
export const DIRECT_MARGIN_BASE_MS = 30 * 60_000;

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * mirakcにつながらない失敗か（保存先が分からない、接続できない・切られた、502〜504）。作り直しの間などの一時的な状態で、
 * 試行を使わず、あとでやり直す。記録がない（404）とは分ける。
 *
 * @param error 判定する失敗。`cause`を5段までたどる
 * @returns つながらない失敗ならtrue
 */
export function isMirakcUnreachable(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e instanceof Error && depth < 5; depth += 1) {
    if (e instanceof TimeshiftLocationError) return true;
    if (
      (e instanceof MirakcApiError || e instanceof HttpStatusError) &&
      [502, 503, 504].includes(e.status)
    ) {
      return true;
    }
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== undefined && UNREACHABLE_CODES.has(code)) return true;
    if (/fetch failed|socket hang up|terminated|aborted/i.test(e.message)) return true;
    e = e.cause;
  }
  return false;
}

/**
 * 流し込みの失敗が、変換のツールが先に終わったことの結果（相手が閉じた、こちらの中断）か。元の側の問題ではない。
 *
 * @param error 判定する失敗
 * @returns ツールが先に終わった結果ならtrue
 */
export function isConsequenceOfToolExit(error: unknown): boolean {
  const e = error as { code?: string; name?: string } | null;
  return (
    e?.name === 'AbortError' ||
    e?.code === 'ABORT_ERR' ||
    e?.code === 'EPIPE' ||
    e?.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    e?.code === 'ERR_STREAM_DESTROYED'
  );
}

/** 直接読みの元の側の失敗（元を読めなかった、大きさや再生時間やPIDが合わない、暗号のまま）。次の試行はコピーする形にする */
export class DirectSourceError extends Error {
  /**
   * @param message 失敗の理由
   * @param cause 元の失敗
   */
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? {} : { cause });
    this.name = 'DirectSourceError';
  }
}

/** 流しながら暗号のままかを見る間隔（バイト）。見つけたら早めに止める */
const UNDECODED_CHECK_BYTES = 32 * 1024 * 1024;

const TS_PACKET = 188;
/** 33ビットのPTSが一周する秒数 */
const PTS_WRAP_SEC = 2 ** 33 / 90_000;

/**
 * 上書きまでの残りが、直接読みに足りるか。読みが上書きの先頭に追いつかれないための条件：
 * 読みの速さがリアルタイムのs倍なら、残りMが番組の長さD×(1/s − 1) を超えていれば追いつかれない。
 * s ≧ 1/3 まで見込んで、M ≧ 30分 + 2D とする（実測の変換はリアルタイムの7〜8倍）。
 * 上書きの見込みが分からない（null）ときは直接読まない。
 *
 * @param overwriteAtMs 記録が上書きされる見込みの時刻（UNIXミリ秒）。分からなければnull
 * @param expectedDurationMs 番組の長さ（ミリ秒）。分からなければ0
 * @param nowMs 現在時刻（UNIXミリ秒）
 * @returns 直接読みに足りるならtrue
 */
export function hasDirectMargin(
  overwriteAtMs: number | null,
  expectedDurationMs: number,
  nowMs: number,
): boolean {
  // 見込みが分からない、番組の長さが分からない（0）ときは、余裕が分からない扱い（コピーしてから変換する）
  if (overwriteAtMs === null || !(expectedDurationMs > 0)) return false;
  return overwriteAtMs - nowMs >= DIRECT_MARGIN_BASE_MS + 2 * expectedDurationMs;
}

/**
 * 読み出しのストリームから、頭のbytes（またはストリームの終わりまで）を読んで返す。残りはiteratorで続きを読む。
 *
 * @param stream 読み出しのストリーム
 * @param bytes 先に読むバイト数
 * @returns 読んだ頭と、残りを読むiterator
 */
export async function readHead(
  stream: Readable,
  bytes: number,
): Promise<{ head: Buffer; iterator: AsyncIterator<Buffer> }> {
  const iterator = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  const parts: Buffer[] = [];
  let total = 0;
  while (total < bytes) {
    const next = await iterator.next();
    if (next.done === true) break;
    parts.push(next.value);
    total += next.value.length;
  }
  return { head: Buffer.concat(parts), iterator };
}

/**
 * バッファ全体を検査する（流れの頭の早見）。
 *
 * @param buffer 検査するTS
 * @returns 検査の結果
 */
export function inspectBuffer(buffer: Buffer): TsInspection {
  const inspector = new TsInspector();
  inspector.push(buffer);
  return inspector.finish();
}

/** 前から順に流しながら、検査・計数・末尾の控えを取る */
export class DirectPump {
  readonly inspector = new TsInspector();
  /** 流したバイト数 */
  bytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  /** 元（リング・ファイル・HTTP）を読む側の失敗。流し込む側（tsreplaceが先に落ちた）の失敗とは分ける */
  sourceError: unknown = null;
  /** 流しながら見て、暗号のままと分かって止めた */
  undecodedStop = false;
  /** 流しながら、映像の解像度が途中で変わったと分かって止めた（分けて変換するので、次はコピーする形。docs/design/convert-direct.md §7） */
  resolutionStop = false;
  private aborted = false;
  private lastUndecodedCheck = 0;
  /** コピーを書けなくなった（空き不足など）。流し込みは止めない */
  private copyFailed = false;

  /**
   * @param head 先に読んだ流れの頭
   * @param iterator 頭の続きを読むiterator
   * @param source 元を読むストリーム（打ち切るときに破棄する）
   * @param onBytes 流したバイト数の合計を受け取るコールバック
   * @param copy 流すのと同時に、同じバイトを書くファイル。なければコピーしない
   */
  constructor(
    private readonly head: Buffer,
    private readonly iterator: AsyncIterator<Buffer>,
    private readonly source: Readable,
    private readonly onBytes: (total: number) => void,
    /** 流すのと同時に、同じバイトを書くファイル（CMの位置を調べるための録画データ）。なければコピーしない */
    private readonly copy: WriteStream | null = null,
  ) {
    copy?.on('error', () => {
      this.copyFailed = true;
    });
  }

  private copyHasFailed(): boolean {
    return this.copyFailed;
  }

  /**
   * コピーを書き込む。書くのが遅ければ待つ（全体が遅くなるだけ）。書けなくなったらコピーをやめて流し込みは続ける。
   *
   * @param chunk 書くバイト列
   */
  private async writeCopy(chunk: Buffer): Promise<void> {
    const copy = this.copy;
    if (copy === null || this.copyFailed) return;
    const flushed = copy.write(chunk);
    if (flushed || this.copyHasFailed()) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        copy.off('drain', done);
        copy.off('error', done);
        resolve();
      };
      copy.once('drain', done);
      copy.once('error', done);
    });
  }

  /**
   * コピーを閉じる。
   *
   * @returns 最後まで書けていればtrue
   */
  private async closeCopy(): Promise<boolean> {
    const copy = this.copy;
    if (copy === null) return false;
    if (this.copyFailed) {
      copy.destroy();
      return false;
    }
    await new Promise<void>((resolve) => {
      copy.once('error', () => {
        resolve();
      });
      copy.end(() => {
        resolve();
      });
    });
    return !this.copyFailed;
  }

  /** 流し終えたあとの、コピーの結果。書き切れていればtrue（大きさの照合は呼び出し側） */
  copyComplete = false;

  /** 元の読みを打ち切る（変換の道具が終わったあと、元の読みで待っている書き手を抜けさせる） */
  abort(): void {
    this.aborted = true;
    this.source.destroy();
  }

  /** 後始末：元の読みとコピーのファイルを閉じる（流し込みを始める前に失敗したときも） */
  dispose(): void {
    this.aborted = true;
    this.source.destroy();
    this.copy?.destroy();
  }

  private see(chunk: Buffer): void {
    this.inspector.push(chunk);
    this.bytes += chunk.length;
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    while (
      this.tail.length > 1 &&
      this.tailBytes - (this.tail[0]?.length ?? 0) >= DIRECT_TAIL_BYTES
    ) {
      this.tailBytes -= this.tail.shift()?.length ?? 0;
    }
    this.onBytes(this.bytes);
    if (this.inspector.resolutionChangeCount > 0 && !this.resolutionStop) {
      this.resolutionStop = true;
      this.source.destroy();
      return;
    }
    if (this.bytes - this.lastUndecodedCheck >= UNDECODED_CHECK_BYTES) {
      this.lastUndecodedCheck = this.bytes;
      const now = this.inspector.finish();
      if (
        isUndecodedSource({ undecoded: now.undecodedPusi, media: now.mediaPusi, durationSec: null })
      ) {
        this.undecodedStop = true;
        this.source.destroy();
      }
    }
  }

  private async *chunks(): AsyncGenerator<Buffer> {
    try {
      // 頭は1MBずつに分けて流す（末尾の控えが頭の大きな塊を抱え込まないように）
      for (let at = 0; at < this.head.length; at += 1024 * 1024) {
        const piece = this.head.subarray(at, at + 1024 * 1024);
        this.see(piece);
        await this.writeCopy(piece);
        yield piece;
      }
      for (;;) {
        let next: IteratorResult<Buffer>;
        try {
          next = await this.iterator.next();
        } catch (error) {
          // 元を読む側の失敗（こちらから打ち切ったのは除く）
          if (!this.aborted) this.sourceError = error;
          throw error;
        }
        if (next.done === true) return;
        this.see(next.value);
        await this.writeCopy(next.value);
        yield next.value;
      }
    } finally {
      this.source.destroy();
      this.copyComplete = await this.closeCopy();
    }
  }

  /**
   * tsreplaceが読むFIFOへ流しきる（終わったら閉じる）。元が途中で切れたら失敗する。
   *
   * @param stdin tsreplaceが読むFIFOへの書き込み口
   * @param signal 中断のシグナル
   * @returns 流しきったら解決するPromise
   */
  run(stdin: Writable, signal?: AbortSignal): Promise<void> {
    return pipeline(
      Readable.from(this.chunks(), { objectMode: false }),
      stdin,
      ...(signal === undefined ? [] : [{ signal }]),
    );
  }

  /**
   * 末尾の控え（188バイトの境に合わせる）。
   *
   * @returns 末尾のTS
   */
  tailBuffer(): Buffer {
    const all = Buffer.concat(this.tail);
    const skip = (TS_PACKET - ((this.bytes - all.length) % TS_PACKET)) % TS_PACKET;
    return all.subarray(skip);
  }
}

/**
 * 元の再生時間（秒）。頭のファイルの開始時刻と、末尾のファイルの終了時刻（開始 + 長さ）の差。
 * 33ビットのPTSが途中で一周したら、一周の分を足す。どれかが読めなければnull。
 *
 * @param headStartSec 頭の開始時刻（秒）
 * @param tailStartSec 末尾の開始時刻（秒）
 * @param tailDurationSec 末尾の長さ（秒）
 * @returns 再生時間（秒）。どれかが読めなければnull
 */
export function durationFromEnds(
  headStartSec: number | null,
  tailStartSec: number | null,
  tailDurationSec: number | null,
): number | null {
  if (headStartSec === null || tailStartSec === null || tailDurationSec === null) return null;
  let sec = tailStartSec + tailDurationSec - headStartSec;
  if (sec < 0) sec += PTS_WRAP_SEC;
  return sec;
}
