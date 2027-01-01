/**
 * DR（放送画質）のダウンロードをstreamer（worker）に頼む。
 *
 * 本体は数GBになるので、fetchではなく`node:http`で受ける。streamerの`POST /downloads`を呼ぶ。
 *
 * @see docs/design/download-backup.md
 * @module
 */
import { type IncomingHttpHeaders, type IncomingMessage, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  type DownloadProbe,
  type DownloadRequest,
  downloadProbeSchema,
} from '@mirune/shared/download';
import { type StreamerErrorCode, streamerErrorSchema } from '@mirune/shared/playback';
import { StreamerError } from './streamer';

/** 応答の頭が届くまで待つ上限（ミリ秒） */
const CONNECT_TIMEOUT_MS = 15_000;

/** streamerからのダウンロードの応答 */
export interface StreamerDownload {
  /** HTTPのステータス（200、206、416のいずれか） */
  status: number;
  /** 応答のヘッダー */
  headers: IncomingHttpHeaders;
  /** 本体。読み手が止めるときはdestroyする（接続も閉じる） */
  body: IncomingMessage;
}

/**
 * streamerにPOSTして、応答の頭が届いたところで返す（本体はまだ流れ始めていない）
 *
 * @param baseUrl streamerのURL
 * @param path リクエストのパス
 * @param payload リクエストの本文
 * @param signal 中断のシグナル
 * @returns 応答
 */
function post(
  baseUrl: string,
  path: string,
  payload: DownloadRequest,
  signal: AbortSignal | undefined,
): Promise<IncomingMessage> {
  const url = new URL(path, baseUrl);
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const text = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = send(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) },
        ...(signal === undefined ? {} : { signal }),
        // 応答の頭までの待ち。本体の転送の長さには掛からない
        timeout: CONNECT_TIMEOUT_MS,
      },
      resolve,
    );
    req.on('timeout', () => {
      req.destroy(new Error('streamerの応答の頭が届かない'));
    });
    req.on('error', (error) => {
      reject(new StreamerError('unreachable', `streamerにつながらない：${String(error)}`));
    });
    req.end(text);
  });
}

/**
 * 応答の本文を上限まで読み、ストリームを閉じる
 *
 * @param stream 応答
 * @param limit 読む上限（バイト）
 * @returns 読んだ内容
 */
async function readAll(stream: IncomingMessage, limit = 64 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) break;
    chunks.push(chunk);
  }
  stream.destroy();
  return Buffer.concat(chunks);
}

/**
 * 失敗の応答から{@link StreamerError}を作る
 *
 * @param response 失敗の応答
 * @returns 作ったエラー。本文を読めなければ`unreachable`
 */
async function failure(response: IncomingMessage): Promise<StreamerError> {
  const text = (await readAll(response)).toString('utf8');
  let parsed: ReturnType<typeof streamerErrorSchema.safeParse>;
  try {
    parsed = streamerErrorSchema.safeParse(JSON.parse(text));
  } catch {
    parsed = streamerErrorSchema.safeParse(null);
  }
  return parsed.success
    ? new StreamerError(parsed.data.error, parsed.data.message ?? parsed.data.error)
    : new StreamerError(
        'unreachable',
        `streamerが想定外の応答を返した（HTTP ${response.statusCode ?? 0}）`,
      );
}

/**
 * 本体を受ける。416は本体のない正常な応答として返す。
 *
 * @param baseUrl streamerのURL
 * @param payload ダウンロードの依頼（GET）
 * @param signal 中断のシグナル
 * @returns 応答（ステータス、ヘッダー、本体）
 * @throws {@link StreamerError} 416以外の4xx・5xx、つながらないとき
 */
export async function startStreamerDownload(
  baseUrl: string,
  payload: DownloadRequest & { method: 'GET' },
  signal?: AbortSignal,
): Promise<StreamerDownload> {
  const response = await post(baseUrl, '/downloads', payload, signal);
  const status = response.statusCode ?? 0;
  if (status === 200 || status === 206 || status === 416) {
    return { status, headers: response.headers, body: response };
  }
  throw await failure(response);
}

/**
 * 事前の確認：大きさ、返す範囲、同時数の空き。本体は流れず、同時数の枠も取らない
 *
 * @param baseUrl streamerのURL
 * @param payload ダウンロードの依頼（HEAD）
 * @param signal 中断のシグナル
 * @returns 確認の結果
 * @throws {@link StreamerError} 200以外の応答、応答を読めないとき、つながらないとき
 */
export async function probeStreamerDownload(
  baseUrl: string,
  payload: DownloadRequest & { method: 'HEAD' },
  signal?: AbortSignal,
): Promise<DownloadProbe> {
  const response = await post(baseUrl, '/downloads', payload, signal);
  if (response.statusCode !== 200) throw await failure(response);
  const text = (await readAll(response)).toString('utf8');
  let parsed: ReturnType<typeof downloadProbeSchema.safeParse>;
  try {
    parsed = downloadProbeSchema.safeParse(JSON.parse(text));
  } catch {
    parsed = downloadProbeSchema.safeParse(null);
  }
  if (!parsed.success) throw new StreamerError('unreachable', 'streamerの応答を読めない');
  return parsed.data;
}

export type { StreamerErrorCode };
