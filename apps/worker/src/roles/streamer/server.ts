/**
 * webからの依頼を受ける内側のHTTPの口（composeの内部ネットワークだけに出す）。
 *
 * - `POST   /sessions`：再生を始める
 * - `GET    /sessions/:id`：いまの状態（録画中は読める範囲が伸びる）
 * - `POST   /sessions/:id/touch`：まだ見ていると知らせる
 * - `DELETE /sessions/:id`：再生を終える（何度でも）
 * - `POST   /downloads`：DR（放送画質）のダウンロード。応答が本体（TSファイル）。HEAD相当はmethodで頼む
 * - `POST   /captures`：キャプチャ（1枚を取り出してarchiveのcaptures/に書く）
 * - `DELETE /captures/:file`：キャプチャのファイルを消す（何度でも）
 *
 * ペイロードのスキーマは`@mirune/shared/playback`と`@mirune/shared/download`。呼び出す側はweb。キューは使わない。
 *
 * @see docs/design/playback.md §3
 * @module
 */
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { Logger } from 'pino';
import { downloadRequestSchema } from '@mirune/shared/download';
import {
  CAPTURE_OVERLAY_MAX_BASE64,
  type StreamerErrorCode,
  captureRequestSchema,
  sessionIdSchema,
  startSessionRequestSchema,
} from '@mirune/shared/playback';
import type { CaptureService } from './capture';
import type { DownloadService } from './download';
import { type SessionManager, StreamerFailure } from './sessions';

/** 依頼の本文の上限（バイト） */
const MAX_BODY_BYTES = 8 * 1024;
/** キャプチャの依頼の本文の上限（バイト）。字幕の絵（base64）を含む */
const MAX_CAPTURE_BODY_BYTES = CAPTURE_OVERLAY_MAX_BASE64 + 64 * 1024;

/** 失敗の種類ごとの、HTTPのステータス */
const statusOf: Record<StreamerErrorCode, number> = {
  invalid_request: 400,
  invalid_path: 400,
  file_not_found: 404,
  too_many_sessions: 503,
  transcode_busy: 503,
  source_unavailable: 404,
  ring_unreadable: 404,
  start_failed: 502,
  not_found: 404,
  too_many_downloads: 503,
  still_recording: 409,
  capture_busy: 503,
};

/**
 * 応答を書く
 *
 * @param res 応答
 * @param status HTTPのステータス
 * @param body JSONにする本文。なければ本文なし
 */
function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res
    .writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    .end(JSON.stringify(body));
}

/**
 * 失敗の応答を書く
 *
 * @param res 応答
 * @param code 失敗の種類
 * @param message 本文に載せる文
 */
const sendError = (res: ServerResponse, code: StreamerErrorCode, message?: string): void => {
  send(res, statusOf[code], { error: code, ...(message === undefined ? {} : { message }) });
};

/**
 * 依頼の本文をJSONとして読む
 *
 * @param req 依頼
 * @param maxBytes 本文の上限（バイト）
 * @returns 読んだJSON
 * @throws 本文が大きすぎる、JSONとして読めないとき（{@link StreamerFailure}）
 */
async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) throw new StreamerFailure('invalid_request', '本文が大きすぎる');
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new StreamerFailure('invalid_request', 'JSONとして読めない');
  }
}

/** セッションのパス（`/sessions/:id`と`/sessions/:id/touch`） */
const SESSION_PATH = /^\/sessions\/([^/]+)(?:\/(touch))?$/;
/** キャプチャのファイルのパス（`/captures/:file`） */
const CAPTURE_PATH = /^\/captures\/([^/]+)$/;

/**
 * webからの依頼を受けるHTTPサーバーを作る（口は開けない。呼び出し側がlistenする）
 *
 * @param manager セッションの管理
 * @param log ログの出力先
 * @param downloads ダウンロードのサービス。なければ`/downloads`は受け付けない
 * @param captures キャプチャのサービス。なければ`/captures`は受け付けない
 * @returns HTTPサーバー
 */
export function createStreamerServer(
  manager: SessionManager,
  log: Logger,
  downloads?: DownloadService,
  captures?: CaptureService,
): Server {
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://streamer.invalid');
    const method = req.method ?? 'GET';

    if (method === 'GET' && url.pathname === '/health') {
      send(res, 200, { status: 'ok', sessions: manager.size });
      return;
    }

    if (method === 'POST' && url.pathname === '/sessions') {
      const parsed = startSessionRequestSchema.safeParse(await readJson(req));
      if (!parsed.success) {
        sendError(res, 'invalid_request', '依頼の形が正しくない');
        return;
      }
      send(res, 201, await manager.start(parsed.data));
      return;
    }

    if (method === 'POST' && url.pathname === '/downloads') {
      const parsed = downloadRequestSchema.safeParse(await readJson(req));
      if (!parsed.success) {
        sendError(res, 'invalid_request', '依頼の形が正しくない');
        return;
      }
      if (downloads === undefined) {
        sendError(res, 'start_failed', 'ダウンロードを受け付けていない');
        return;
      }
      await downloads.handle(parsed.data, res);
      return;
    }

    if (method === 'POST' && url.pathname === '/captures') {
      const parsed = captureRequestSchema.safeParse(await readJson(req, MAX_CAPTURE_BODY_BYTES));
      if (!parsed.success) {
        sendError(res, 'invalid_request', '依頼の形が正しくない');
        return;
      }
      if (captures === undefined) {
        sendError(res, 'start_failed', 'キャプチャを受け付けていない');
        return;
      }
      send(res, 201, await captures.capture(parsed.data));
      return;
    }

    const capturePath = CAPTURE_PATH.exec(url.pathname);
    if (capturePath !== null && method === 'DELETE' && captures !== undefined) {
      await captures.remove(capturePath[1] ?? '');
      send(res, 204);
      return;
    }

    const match = SESSION_PATH.exec(url.pathname);
    if (match !== null) {
      const id = match[1] ?? '';
      if (!sessionIdSchema.safeParse(id).success) {
        sendError(res, 'invalid_request', 'セッションIDが正しくない');
        return;
      }
      if (match[2] === 'touch' && method === 'POST') {
        if (manager.touch(id)) send(res, 204);
        else sendError(res, 'not_found');
        return;
      }
      if (match[2] === undefined && method === 'GET') {
        const info = await manager.info(id);
        if (info === null) sendError(res, 'not_found');
        else send(res, 200, info);
        return;
      }
      if (match[2] === undefined && method === 'DELETE') {
        await manager.end(id);
        send(res, 204);
        return;
      }
    }
    sendError(res, 'not_found');
  };

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof StreamerFailure) {
        sendError(res, error.code, error.message);
        return;
      }
      log.error({ err: error }, 'streamerの依頼を処理できなかった');
      if (!res.headersSent) sendError(res, 'start_failed');
      else res.destroy();
    });
  });
}
