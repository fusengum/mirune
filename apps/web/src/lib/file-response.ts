/**
 * 通常ファイルを、Range・ダウンロードの再開に対応した応答として返す。
 *
 * @module
 */
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { parseRange } from '@mirune/shared/download';

export { parseRange };

/**
 * Content-Lengthのヘッダーの名前。
 * Next.js 16.4.5以降はroute handlerのResponseから`content-length`を外して`chunked`で送るので、
 * 同じ値をこの名前でも添え、本番の前処理（`deploy/web/server-content-length.cjs`）がNodeの応答に書くときに
 * `content-length`に戻す。
 *
 * @see docs/design/playback.md §12
 */
export const CONTENT_LENGTH_HINT = 'x-mirune-content-length';

/**
 * 長さのヘッダーを作る。`content-length`と、`CONTENT_LENGTH_HINT`に同じ値を入れる。
 *
 * @param bytes 本体の大きさ（バイト）
 * @returns ヘッダー
 */
export const lengthHeaders = (bytes: number): Record<string, string> => ({
  'content-length': String(bytes),
  [CONTENT_LENGTH_HINT]: String(bytes),
});

/** `fileResponse`の指定 */
export interface FileResponseOptions {
  /** `content-type`ヘッダーの値 */
  contentType: string;
  /** `cache-control`ヘッダーの値 */
  cacheControl: string;
  /** 要求のRangeヘッダー（なければnull） */
  range: string | null;
  /**
   * Rangeのない要求で、この大きさ（バイト）以下のファイルは、ストリームにせず一度に読んで返す。小さな断片は
   * ストリームの変換と細かい分割（64KBごと）を通すより、一括の方が速く、Content-Lengthもそろう
   */
  inMemoryLimit?: number;
  /** 応答に足すヘッダー（Content-Dispositionなど） */
  headers?: Record<string, string>;
  /**
   * 強いETagとLast-Modifiedを付け、If-Rangeが合わなければRangeを無視して全体を返す。
   * ダウンロードの再開（ブラウザはETagかLast-Modifiedがないと再開を試みない）で使う
   */
  validators?: { ifRange: string | null };
  /** HEAD用：ヘッダーだけ返し、本体は読まない */
  headOnly?: boolean;
}

/**
 * 通常ファイル1つをストリームで返す。Range（1つ）に対応する。
 * 呼び出し側が、利用者の入力からではなくDBの値や許可した名前だけでパスを作ること。
 *
 * @param path 返すファイルのパス
 * @param options 応答の指定
 * @returns 200（全体）、206（Rangeの範囲）、416（Rangeが範囲外）、404（通常ファイルがない）のどれかの応答。
 *   `headOnly`のときは本体なしで、ヘッダーのみ返す
 */
export async function fileResponse(path: string, options: FileResponseOptions): Promise<Response> {
  const info = await stat(path).catch(() => null);
  if (info?.isFile() !== true) return new Response(null, { status: 404 });

  const etag = `"f-${info.size}-${Math.floor(info.mtimeMs)}"`;
  const base = {
    'content-type': options.contentType,
    'cache-control': options.cacheControl,
    'accept-ranges': 'bytes',
    ...(options.validators === undefined
      ? {}
      : { etag, 'last-modified': new Date(info.mtimeMs).toUTCString() }),
    ...options.headers,
  };
  // If-RangeがETagと合わなければ、続きではなく全体を返す（中身が変わったファイルの続きを渡さない）
  const rangeHeader =
    options.validators !== undefined &&
    options.validators.ifRange !== null &&
    options.validators.ifRange.trim() !== etag
      ? null
      : options.range;
  if (options.headOnly === true) {
    const range = rangeHeader === null ? null : parseRange(rangeHeader, info.size);
    if (rangeHeader !== null && range === null) {
      return new Response(null, {
        status: 416,
        headers: { 'content-range': `bytes */${info.size}` },
      });
    }
    return new Response(null, {
      status: range === null ? 200 : 206,
      headers: {
        ...base,
        ...lengthHeaders(range === null ? info.size : range.end - range.start + 1),
        ...(range === null
          ? {}
          : { 'content-range': `bytes ${range.start}-${range.end}/${info.size}` }),
      },
    });
  }
  const stream = (start?: number, end?: number): ReadableStream =>
    Readable.toWeb(
      createReadStream(path, start === undefined ? {} : { start, end }),
    ) as unknown as ReadableStream;

  if (rangeHeader === null) {
    if (options.inMemoryLimit !== undefined && info.size <= options.inMemoryLimit) {
      const body = await readFile(path).catch(() => null);
      if (body === null) return new Response(null, { status: 404 });
      return new Response(new Uint8Array(body), {
        status: 200,
        headers: { ...base, ...lengthHeaders(body.length) },
      });
    }
    return new Response(stream(), {
      status: 200,
      headers: { ...base, ...lengthHeaders(info.size) },
    });
  }
  const range = parseRange(rangeHeader, info.size);
  if (range === null) {
    return new Response(null, {
      status: 416,
      headers: { 'content-range': `bytes */${info.size}` },
    });
  }
  return new Response(stream(range.start, range.end), {
    status: 206,
    headers: {
      ...base,
      ...lengthHeaders(range.end - range.start + 1),
      'content-range': `bytes ${range.start}-${range.end}/${info.size}`,
    },
  });
}
