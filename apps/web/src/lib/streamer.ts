/**
 * streamer（worker）のHTTP APIを呼ぶクライアント。再生セッションの開始・状態・終了と、キャプチャの作成・削除。
 *
 * @see docs/design/playback.md
 * @module
 */
import type { PlaybackSource } from './programs';
import {
  type CaptureRequest,
  type CaptureResponse,
  type SessionInfo,
  type StartSessionRequest,
  type StartSessionResponse,
  type StreamerErrorCode,
  captureResponseSchema,
  sessionInfoSchema,
  startSessionResponseSchema,
  streamerErrorSchema,
} from '@mirune/shared/playback';

/** streamerからの失敗。`unreachable`は、つながらなかった・時間切れ・想定外の応答 */
export class StreamerError extends Error {
  /**
   * @param code streamerが返したエラーの種類。つながらないときなどは`unreachable`
   * @param message 説明
   */
  constructor(
    readonly code: StreamerErrorCode | 'unreachable',
    message: string,
  ) {
    super(message);
    this.name = 'StreamerError';
  }
}

/** 最初のセグメントができるまでstreamerが待つ上限（20秒）より少し長く待つ（ミリ秒） */
const START_TIMEOUT_MS = 25_000;
/** 短い問い合わせの上限（ミリ秒） */
const QUICK_TIMEOUT_MS = 5_000;

/** 差し替えられる`fetch` */
type FetchLike = typeof fetch;

/**
 * streamerを呼ぶ
 *
 * @param fetchImpl `fetch`の実装
 * @param baseUrl streamerのURL
 * @param path リクエストのパス
 * @param init リクエストの設定
 * @param timeoutMs 待つ上限（ミリ秒）
 * @returns 応答
 * @throws {@link StreamerError} つながらない・時間切れのとき（`unreachable`）
 */
async function call(
  fetchImpl: FetchLike,
  baseUrl: string,
  path: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await fetchImpl(new URL(path, baseUrl), {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
  } catch (error) {
    throw new StreamerError('unreachable', `streamerにつながらない：${String(error)}`);
  }
}

/**
 * 失敗の応答から{@link StreamerError}を作る
 *
 * @param response 失敗の応答
 * @returns 作ったエラー
 */
async function failure(response: Response): Promise<StreamerError> {
  const parsed = streamerErrorSchema.safeParse(await response.json().catch(() => null));
  return parsed.success
    ? new StreamerError(parsed.data.error, parsed.data.message ?? parsed.data.error)
    : new StreamerError('unreachable', `streamerが想定外の応答を返した（HTTP ${response.status}）`);
}

/**
 * 再生を始めて、セッションIDと開始時の状態を返す
 *
 * @param baseUrl streamerのURL
 * @param request 再生の開始の依頼
 * @param fetchImpl `fetch`の実装
 * @returns セッションIDと開始時の状態
 * @throws {@link StreamerError} 失敗の応答、応答を読めないとき、つながらないとき
 */
export async function startStreamerSession(
  baseUrl: string,
  request: StartSessionRequest,
  fetchImpl: FetchLike = fetch,
): Promise<StartSessionResponse> {
  const response = await call(
    fetchImpl,
    baseUrl,
    '/sessions',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    },
    START_TIMEOUT_MS,
  );
  if (!response.ok) throw await failure(response);
  const parsed = startSessionResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new StreamerError('unreachable', 'streamerの応答を読めない');
  return parsed.data;
}

/**
 * いまの状態を読む（録画中は読める範囲が伸びる）
 *
 * @param baseUrl streamerのURL
 * @param sessionId セッションID
 * @param fetchImpl `fetch`の実装
 * @returns 状態。知らないセッションならnull
 * @throws {@link StreamerError} 404以外の失敗、応答を読めないとき、つながらないとき
 */
export async function getStreamerSessionInfo(
  baseUrl: string,
  sessionId: string,
  fetchImpl: FetchLike = fetch,
): Promise<SessionInfo | null> {
  const response = await call(
    fetchImpl,
    baseUrl,
    `/sessions/${sessionId}`,
    { method: 'GET' },
    QUICK_TIMEOUT_MS,
  );
  if (response.status === 404) return null;
  if (!response.ok) throw await failure(response);
  const parsed = sessionInfoSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new StreamerError('unreachable', 'streamerの応答を読めない');
  return parsed.data;
}

/**
 * まだ視聴していると知らせる
 *
 * @param baseUrl streamerのURL
 * @param sessionId セッションID
 * @param fetchImpl `fetch`の実装
 * @returns 知らせられたら`true`。知らないセッション（終わった・掃除された）なら`false`
 * @throws {@link StreamerError} 404以外の失敗、つながらないとき
 */
export async function touchStreamerSession(
  baseUrl: string,
  sessionId: string,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  const response = await call(
    fetchImpl,
    baseUrl,
    `/sessions/${sessionId}/touch`,
    { method: 'POST' },
    QUICK_TIMEOUT_MS,
  );
  if (response.status === 204) return true;
  if (response.status === 404) return false;
  throw await failure(response);
}

/**
 * 再生を終える（何度呼んでもよい）
 *
 * @param baseUrl streamerのURL
 * @param sessionId セッションID
 * @param fetchImpl `fetch`の実装
 * @throws {@link StreamerError} 失敗の応答、つながらないとき
 */
export async function endStreamerSession(
  baseUrl: string,
  sessionId: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const response = await call(
    fetchImpl,
    baseUrl,
    `/sessions/${sessionId}`,
    { method: 'DELETE' },
    QUICK_TIMEOUT_MS,
  );
  if (!response.ok) throw await failure(response);
}

/**
 * 再生元（DBから決めたもの）を、streamerへの依頼の再生元の部分にする（再生の開始とキャプチャで共通）
 *
 * @param source 再生元
 * @returns 依頼の再生元の部分
 */
export function streamerSourceOf(source: PlaybackSource) {
  switch (source.kind) {
    case 'converted':
      return { source: 'converted' as const, path: source.path };
    case 'broadcast_copy':
      return {
        source: 'broadcast_copy' as const,
        path: source.path,
        durationSec: source.durationSec,
        ...(source.growing === true ? { growing: true as const } : {}),
      };
    case 'broadcast_detached':
      return {
        source: 'broadcast_detached' as const,
        recordId: source.recordId,
        ring: source.ring,
        sizeBytes: source.sizeBytes,
        durationSec: source.durationSec,
      };
    case 'broadcast':
      return {
        source: 'broadcast' as const,
        recorder: source.recorder,
        recordId: source.recordId,
        ...(source.ring === null ? {} : { ring: source.ring }),
      };
  }
}

/**
 * キャプチャ（1枚を取り出してarchiveの`captures/`に書く）。DRの読み取りとffmpegで数秒かかる
 *
 * @param baseUrl streamerのURL
 * @param request キャプチャの依頼
 * @param fetchImpl `fetch`の実装
 * @returns キャプチャの結果
 * @throws {@link StreamerError} 失敗の応答、応答を読めないとき、つながらないとき
 */
export async function captureStreamer(
  baseUrl: string,
  request: CaptureRequest,
  fetchImpl: FetchLike = fetch,
): Promise<CaptureResponse> {
  const response = await call(
    fetchImpl,
    baseUrl,
    '/captures',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    },
    START_TIMEOUT_MS,
  );
  if (!response.ok) throw await failure(response);
  const parsed = captureResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new StreamerError('unreachable', 'streamerの応答を読めない');
  return parsed.data;
}

/**
 * キャプチャのファイルを消す（何度呼んでもよい）
 *
 * @param baseUrl streamerのURL
 * @param file キャプチャのファイル名
 * @param fetchImpl `fetch`の実装
 * @throws {@link StreamerError} 失敗の応答、つながらないとき
 */
export async function deleteStreamerCapture(
  baseUrl: string,
  file: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const response = await call(
    fetchImpl,
    baseUrl,
    `/captures/${encodeURIComponent(file)}`,
    { method: 'DELETE' },
    QUICK_TIMEOUT_MS,
  );
  if (!response.ok) throw await failure(response);
}
