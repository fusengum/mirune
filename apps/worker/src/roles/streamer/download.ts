/**
 * DR（放送画質）のダウンロード。
 *
 * 残っているDRを、読み手（リングの直接読み、records API、copy、detached）から番組の範囲だけ切り出し、
 * 作業領域に書かずに、読みながらHTTPの応答として流す。大きい（1時間で7.5GB前後）ので、
 *
 * - 同時の数に上限を持つ（全録の書き込みとHDDを取り合う）。スロットはGETの間だけ持つ
 * - RangeとETagに対応する（ブラウザのダウンロードの再開が効く）
 * - 読む前に、記録がまだあることを確かめる（上書きされた記録の続きを渡さない）
 *
 * webが`@mirune/shared/download`の`DownloadRequest`をstreamerのHTTPに送って呼び出す。キューは使わない。
 *
 * @see docs/design/download-backup.md §1
 * @module
 */
import type { ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Logger } from 'pino';
import {
  DOWNLOAD_CONTENT_TYPE,
  type DownloadProbe,
  type DownloadRequest,
  decideRange,
  downloadEtag,
} from '@mirune/shared/download';
import { RecordGone, type RecordReader } from '../../adapters/playback/record-reader';
import {
  type BroadcastInput,
  type BroadcastInputDeps,
  createBroadcastInputs,
} from './broadcast-input';
import { StreamerFailure } from './sessions';

/** 同時のダウンロードのスロット。待たせず、取れなければ断る（待ちの列を持たない） */
export class DownloadGate {
  private active = 0;

  /**
   * @param max 同時に取れるスロットの数
   */
  constructor(readonly max: number) {}

  /**
   * 使用中のスロットの数
   *
   * @returns 使用中の数
   */
  get inUse(): number {
    return this.active;
  }

  /**
   * スロットが埋まっているか
   *
   * @returns 埋まっていればtrue
   */
  get isFull(): boolean {
    return this.active >= this.max;
  }

  /**
   * スロットを取る。返した関数で手放す（何度呼んでもよい）
   *
   * @returns 手放す関数。取れなければnull
   */
  tryAcquire(): (() => void) | null {
    if (this.isFull) return null;
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
    };
  }
}

/** 記録を読む1区間の長さ（バイト。16MiB）。区間ごとに、記録が上書きされていないかを確かめる */
export const DEFAULT_SLICE_BYTES = 16 * 1024 * 1024;

/** {@link streamRecordRange}の引数 */
export interface StreamRangeOptions {
  /** 記録の頭からの、読み始めるバイト位置 */
  start: number;
  /** 記録の頭からの、読み終わるバイト位置（含む） */
  end: number;
  /** 中止のシグナル */
  signal: AbortSignal;
  /** 1区間の長さ（バイト）。なければ{@link DEFAULT_SLICE_BYTES} */
  sliceBytes?: number;
}

/**
 * 記録の [start, end] を、区間に分けて流すReadableを作る。
 *
 * - 区間の前に、記録がまだあって録画が終わっていることを確かめる。上書きで消えていれば失敗にして、
 *   応答を途中で切る（ブラウザは失敗として扱い、再開の要求は404になる）。区間の長さは16MBなので、
 *   確かめてから読み終えるまでの間は1秒に満たない
 * - 区間が短く終わったとき（記録の終わりを読み切れなかった）も失敗にする。黙って短いファイルを渡さない
 *
 * @param reader 記録の読み手
 * @param options 読む範囲、中止のシグナル、1区間の長さ
 * @returns バイト列のReadable。読めなくなったときは、流れの中でエラーにする
 */
export function streamRecordRange(reader: RecordReader, options: StreamRangeOptions): Readable {
  const slice = options.sliceBytes ?? DEFAULT_SLICE_BYTES;
  async function* chunks(): AsyncGenerator<Buffer> {
    let pos = options.start;
    const stop = options.end + 1;
    while (pos < stop) {
      const snapshot = await reader.snapshot();
      if (snapshot.recording) throw new RecordGone('録画が終わっていない記録は読めない');
      if (snapshot.readableBytes < Math.min(stop, pos + slice)) {
        throw new RecordGone('記録の読める範囲が足りない（上書きされた可能性がある）');
      }
      const sliceEnd = Math.min(stop, pos + slice);
      const source = await reader.open(pos, sliceEnd, options.signal);
      let got = 0;
      for await (const chunk of source as AsyncIterable<Buffer>) {
        got += chunk.length;
        yield chunk;
      }
      if (got !== sliceEnd - pos) {
        throw new Error(`記録を最後まで読めなかった（${got} / ${sliceEnd - pos}バイト）`);
      }
      pos = sliceEnd;
    }
  }
  return Readable.from(chunks(), { objectMode: false });
}

/** {@link createDownloadService}の依存 */
export interface DownloadServiceDeps extends BroadcastInputDeps {
  /** 同時のダウンロードの上限 */
  maxConcurrent: number;
  /** 1区間の長さ（バイト。試験用） */
  sliceBytes?: number;
}

/** ダウンロードの依頼を処理するサービス */
export interface DownloadService {
  /** 同時数の管理 */
  readonly gate: DownloadGate;
  /**
   * 依頼を処理してresに書く。応答を始める前の失敗はStreamerFailureで投げる（呼び出し側がJSONのエラーにする）。
   * 応答を始めたあとの失敗（読めなくなった、ブラウザが切った）は、ここで接続を切ってログに残し、投げない。
   */
  handle: (request: DownloadRequest, res: ServerResponse) => Promise<void>;
}

/**
 * 例外から、ログに出す文を取る
 *
 * @param error 例外
 * @returns 文
 */
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * ダウンロードのサービスを作る
 *
 * @param deps ディレクトリ、mirakcのクライアント、同時数の上限
 * @returns スロットと、依頼を処理する関数
 */
export function createDownloadService(deps: DownloadServiceDeps): DownloadService {
  const gate = new DownloadGate(deps.maxConcurrent);
  const log: Logger = deps.log.child({ part: 'download' });
  const inputs = createBroadcastInputs(deps);

  const openInput = (request: DownloadRequest): Promise<BroadcastInput> => {
    switch (request.source) {
      case 'broadcast':
        return inputs.openTimeshift(request);
      case 'broadcast_copy':
        return inputs.openCopy(request);
      case 'broadcast_detached':
        return inputs.openDetached(request);
    }
  };

  async function handle(request: DownloadRequest, res: ServerResponse): Promise<void> {
    // スロット：GETは取り、HEAD（事前の確認）は空きだけ見る
    let release: (() => void) | null = null;
    if (request.method === 'GET') {
      release = gate.tryAcquire();
      if (release === null) {
        log.info(
          { userId: request.userId, mediaId: request.mediaId, active: gate.inUse, max: gate.max },
          'ダウンロードの同時数の上限に達しているので断った',
        );
        throw new StreamerFailure('too_many_downloads', 'ダウンロードの同時数の上限に達している');
      }
    } else if (gate.isFull) {
      throw new StreamerFailure('too_many_downloads', 'ダウンロードの同時数の上限に達している');
    }

    let input: BroadcastInput;
    try {
      input = await openInput(request);
      const { head } = input.reader;
      if (head.recording) {
        throw new StreamerFailure(
          'still_recording',
          '録画中の番組のDR（放送画質）は、録画が終わるまでダウンロードできない',
        );
      }
      if (head.sizeBytes <= 0) {
        throw new StreamerFailure('source_unavailable', '記録の大きさが0');
      }
    } catch (error) {
      release?.();
      throw error;
    }

    const { reader } = input;
    const size = reader.head.sizeBytes;
    const etag = downloadEtag(request.mediaId, size);
    const decision = decideRange({
      range: request.range,
      ifRange: request.ifRange,
      etag,
      size,
    });
    if (decision.status === 416) {
      release?.();
      if (request.method === 'HEAD') {
        const probe: DownloadProbe = { status: 416, size, etag };
        res
          .writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          .end(JSON.stringify(probe));
      } else {
        res.writeHead(416, { 'content-range': `bytes */${size}`, etag }).end();
      }
      return;
    }

    const length = decision.end - decision.start + 1;
    const headers: Record<string, string | number> = {
      'content-type': DOWNLOAD_CONTENT_TYPE,
      'content-length': length,
      'accept-ranges': 'bytes',
      etag,
      ...(decision.status === 206
        ? { 'content-range': `bytes ${decision.start}-${decision.end}/${size}` }
        : {}),
    };
    const base = {
      userId: request.userId,
      mediaId: request.mediaId,
      source: request.source,
      reader: reader.kind,
      start: decision.start,
      end: decision.end,
      size,
      ...input.label,
    };

    if (request.method === 'HEAD') {
      const probe: DownloadProbe = {
        status: decision.status,
        size,
        start: decision.start,
        end: decision.end,
        etag,
      };
      res
        .writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        .end(JSON.stringify(probe));
      return;
    }

    const controller = new AbortController();
    let sent = 0;
    const startedAt = Date.now();
    const onClose = () => {
      if (!res.writableFinished) controller.abort();
    };
    res.once('close', onClose);
    log.info({ ...base, active: gate.inUse, max: gate.max }, 'ダウンロードを始めた');
    res.writeHead(decision.status, headers);
    const body = streamRecordRange(reader, {
      start: decision.start,
      end: decision.end,
      signal: controller.signal,
      ...(deps.sliceBytes === undefined ? {} : { sliceBytes: deps.sliceBytes }),
    });
    body.on('data', (chunk: Buffer) => {
      sent += chunk.length;
    });
    try {
      await pipeline(body, res, { signal: controller.signal });
      log.info(
        { ...base, result: 'completed', sentBytes: sent, elapsedMs: Date.now() - startedAt },
        'ダウンロードを完了した',
      );
    } catch (error) {
      // ブラウザが切った（一時停止、取り消し）か、記録が読めなくなった。どちらも接続を切る
      // （content-lengthより短いまま閉じるので、ブラウザは失敗として扱い、Rangeで再開できる）
      const clientGone = controller.signal.aborted;
      if (clientGone) {
        log.info(
          { ...base, result: 'aborted', sentBytes: sent, elapsedMs: Date.now() - startedAt },
          'ダウンロードが途中で止まった（ブラウザが切った）',
        );
      } else {
        log.warn(
          {
            ...base,
            result: 'failed',
            sentBytes: sent,
            elapsedMs: Date.now() - startedAt,
            error: errorMessage(error),
          },
          'ダウンロードを続けられなかった',
        );
      }
      body.destroy();
      res.destroy();
    } finally {
      res.off('close', onClose);
      release?.();
    }
  }

  return { gate, handle };
}
