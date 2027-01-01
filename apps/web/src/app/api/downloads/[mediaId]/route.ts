/**
 * GET・HEAD /api/downloads/{mediaId}：TSファイルのダウンロード。
 *
 * 呼び出せる人：ユーザーを選択した人（管理者・標準ユーザーとも）。
 *
 * @see docs/design/download-backup.md §1
 * @module
 */
import { getCurrentUser } from '../../../../lib/current-user';
import { Readable } from 'node:stream';
import {
  DOWNLOAD_CONTENT_TYPE,
  type DownloadRequest,
  contentDisposition,
} from '@mirune/shared/download';
import { isCrossSite, json, viewerRequired } from '../../../../lib/api';
import { getDb } from '../../../../lib/db';
import { logDownload } from '../../../../lib/download-log';
import { getEnv } from '../../../../lib/env';
import { fileResponse } from '../../../../lib/file-response';
import { isInsideRootReal } from '../../../../lib/paths';
import { getDownloadTarget } from '../../../../lib/programs';
import { StreamerError } from '../../../../lib/streamer';
import { probeStreamerDownload, startStreamerDownload } from '../../../../lib/streamer-download';

export const dynamic = 'force-dynamic';

/**
 * 大きさを入れる見出しの名前。HEADの応答のContent-Lengthは、本体のない応答では経路の途中で落ちることがある
 * （Next.jsが外す）。画面が大きさを読めるよう、同じ値を別のヘッダーにも入れる
 */
const SIZE_HEADER = 'x-mirune-size';

/**
 * HEADの応答に、Content-Lengthと同じ値を別の見出しにも入れる
 *
 * @param response 元の応答
 * @returns 大きさの見出しを足した、本体のない応答（Content-Lengthがなければ元のまま）
 */
function withSize(response: Response): Response {
  const length = response.headers.get('content-length');
  if (length === null) return response;
  const headers = new Headers(response.headers);
  headers.set(SIZE_HEADER, length);
  return new Response(null, { status: response.status, headers });
}

/** ルートの引数 */
interface Context {
  params: Promise<{ mediaId: string }>;
}

/**
 * TSファイルのダウンロード。mediaIdで、変換済みの番組かDR（放送画質）を選ぶ。
 *  - 変換済み：保存先のファイルをそのまま返す（Rangeと再開に対応）
 *  - DR（放送画質）：streamerが残っている記録を切り出して流す。作業領域には書かない。Rangeと再開に対応する。
 *    同時数の上限があり、超えると503。録画中の番組は409
 * HEADは事前の確認（大きさと、DRは同時数の空き）で、本体は流さない。画面はこれで失敗を先に伝える。
 * 場所はすべてDBの値で決め、利用者からは番号しか受け取らない。
 *
 * @param request 要求（`range`・`if-range`ヘッダーを読む）
 * @param context ルートの引数（`params.mediaId`は実体の番号）
 * @param method `GET`か`HEAD`
 * @returns 200・206 本文はTS（HEADは本文なしで、大きさは`x-mirune-size`）。416 範囲が合わない。
 * 失敗は`{ error }`（HEADは`x-mirune-error`見出し）：401 `viewer_required`、403 `bad_request`（別のサイトから）、
 * 404 `not_found`・`ring_unreadable`・`source_unavailable`、409 `still_recording`、
 * 502 `unavailable`、503 `too_many_downloads`（`retry-after`つき）
 */
async function handle(request: Request, context: Context, method: 'GET' | 'HEAD') {
  /**
   * 失敗の応答。GETはJSONで理由を返す。HEADは本体を持てないので、理由を`x-mirune-error`に入れる
   * （画面はHEADで事前に確かめ、理由を利用者の言葉にする）
   *
   * @param status HTTPのステータス
   * @param error 理由の識別子
   * @param headers 足す見出し
   * @returns 失敗の応答
   */
  const fail = (status: number, error: string, headers: Record<string, string> = {}): Response =>
    method === 'HEAD'
      ? new Response(null, {
          status,
          headers: { 'cache-control': 'no-store', 'x-mirune-error': error, ...headers },
        })
      : json(status, { error }, headers);

  if (isCrossSite(request)) return fail(403, 'bad_request');
  const user = await getCurrentUser();
  if (user === null) return viewerRequired();
  const raw = (await context.params).mediaId;
  const mediaId = /^\d{1,15}$/.test(raw) ? Number(raw) : null;
  if (mediaId === null) return fail(404, 'not_found');

  const env = getEnv();
  const target = await getDownloadTarget(getDb(), mediaId);
  if (target === null) return fail(404, 'not_found');
  const { source } = target;
  const range = request.headers.get('range');
  const ifRange = request.headers.get('if-range');
  const log = (outcome: 'started' | 'refused', reason?: string) => {
    logDownload({
      userId: user.id,
      mediaId,
      source: source.kind,
      outcome,
      ...(reason === undefined ? {} : { reason }),
      range,
    });
  };
  const disposition = { 'content-disposition': contentDisposition(target.fileName) };

  if (source.kind === 'converted') {
    if (!(await isInsideRootReal(env.MIRUNE_ARCHIVE_ROOT, source.path))) {
      console.error(`変換済みの場所が置き場の外にある（media ${mediaId}）：${source.path}`);
      log('refused', 'not_found');
      return fail(404, 'not_found');
    }
    const response = await fileResponse(source.path, {
      contentType: DOWNLOAD_CONTENT_TYPE,
      cacheControl: 'private, no-store',
      range,
      headers: disposition,
      validators: { ifRange },
      headOnly: method === 'HEAD',
    });
    if (response.status === 404) {
      log('refused', 'not_found');
      return fail(404, 'not_found');
    }
    if (method === 'GET') log('started');
    return method === 'HEAD' ? withSize(response) : response;
  }

  // DR（放送画質）
  if (target.recording) {
    log('refused', 'still_recording');
    return fail(409, 'still_recording');
  }
  const common = { mediaId, userId: user.id, range, ifRange } as const;
  const payload = (m: 'GET' | 'HEAD'): DownloadRequest =>
    source.kind === 'broadcast_copy'
      ? {
          ...common,
          method: m,
          source: 'broadcast_copy',
          path: source.path,
          durationSec: source.durationSec,
        }
      : source.kind === 'broadcast_detached'
        ? {
            ...common,
            method: m,
            source: 'broadcast_detached',
            recordId: source.recordId,
            ring: source.ring,
            sizeBytes: source.sizeBytes,
            durationSec: source.durationSec,
          }
        : {
            ...common,
            method: m,
            source: 'broadcast',
            recorder: source.recorder,
            recordId: source.recordId,
            ...(source.ring === null ? {} : { ring: source.ring }),
          };

  try {
    if (method === 'HEAD') {
      const probe = await probeStreamerDownload(
        env.MIRUNE_STREAMER_URL,
        { ...payload('HEAD'), method: 'HEAD' },
        request.signal,
      );
      if (probe.status === 416) {
        return new Response(null, {
          status: 416,
          headers: { 'content-range': `bytes */${probe.size}`, etag: probe.etag },
        });
      }
      const start = probe.start ?? 0;
      const end = probe.end ?? probe.size - 1;
      return new Response(null, {
        status: probe.status,
        headers: {
          'content-type': DOWNLOAD_CONTENT_TYPE,
          'content-length': String(end - start + 1),
          [SIZE_HEADER]: String(end - start + 1),
          'accept-ranges': 'bytes',
          'cache-control': 'private, no-store',
          etag: probe.etag,
          ...disposition,
          ...(probe.status === 206
            ? { 'content-range': `bytes ${start}-${end}/${probe.size}` }
            : {}),
        },
      });
    }

    const upstream = await startStreamerDownload(
      env.MIRUNE_STREAMER_URL,
      { ...payload('GET'), method: 'GET' },
      request.signal,
    );
    const headers = new Headers({
      'cache-control': 'private, no-store',
      'accept-ranges': 'bytes',
      ...disposition,
    });
    for (const name of ['content-type', 'content-length', 'content-range', 'etag'] as const) {
      const value = upstream.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    if (upstream.status === 416) {
      upstream.body.resume();
      return new Response(null, { status: 416, headers });
    }
    log('started');
    // ブラウザが切ったら、streamerへの接続も閉じる（streamerが席を手放す）
    request.signal.addEventListener(
      'abort',
      () => {
        upstream.body.destroy();
      },
      { once: true },
    );
    return new Response(Readable.toWeb(upstream.body) as unknown as ReadableStream, {
      status: upstream.status,
      headers,
    });
  } catch (error) {
    if (error instanceof StreamerError) {
      log('refused', error.code);
      if (error.code === 'too_many_downloads') {
        return fail(503, 'too_many_downloads', { 'retry-after': '60' });
      }
      if (error.code === 'still_recording') return fail(409, 'still_recording');
      if (error.code === 'ring_unreadable') return fail(404, 'ring_unreadable');
      if (error.code === 'source_unavailable') {
        console.error(`ダウンロード元が読めない（media ${mediaId}）：${error.message}`);
        return fail(404, 'source_unavailable');
      }
      if (error.code === 'file_not_found' || error.code === 'invalid_path') {
        console.error(
          `ダウンロードを始められない（media ${mediaId}）：${error.code} ${error.message}`,
        );
        return fail(404, 'not_found');
      }
      console.error(
        `ダウンロードを始められない（media ${mediaId}）：${error.code} ${error.message}`,
      );
    } else {
      console.error('ダウンロードを始められない', error);
    }
    return fail(502, 'unavailable');
  }
}

/**
 * ダウンロードの本体を返す
 *
 * @param request 要求
 * @param context ルートの引数
 * @returns `handle`の応答
 */
export function GET(request: Request, context: Context): Promise<Response> {
  return handle(request, context, 'GET');
}

/**
 * ダウンロードの事前の確認（大きさと、DRは同時数の空き）。本体は流さない
 *
 * @param request 要求
 * @param context ルートの引数
 * @returns `handle`の応答（本文なし）
 */
export function HEAD(request: Request, context: Context): Promise<Response> {
  return handle(request, context, 'HEAD');
}
