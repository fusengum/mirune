/**
 * 取得元への通信。httpsのみ。認証のヘッダーは、設定した置き場（origin）にのみ送る。
 *
 * @module
 */
import { ReleaseError } from './error';

/** 通信の時間の上限（ミリ秒） */
export const RELEASE_TIMEOUT_MS = 20_000;
/** 応答の本文の上限（バイト） */
const MAX_BYTES = 4 * 1024 * 1024;
/** 追いかける転送の回数の上限 */
const MAX_REDIRECTS = 5;

/** 通信に使う関数（試験で差し替える） */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** 通信の相手と認証 */
export interface ReleaseHttp {
  fetch: FetchLike;
  /** 認証のヘッダーを送ってよい置き場（`https://ホスト`） */
  authOrigin: string;
  /** 認証のヘッダー。トークンがなければ空 */
  authHeaders: Record<string, string>;
}

/**
 * URLがhttpsであることを確かめる。
 *
 * @param value - URL
 * @returns URL
 * @throws {ReleaseError} URLでないか、httpsでないとき
 */
function httpsUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ReleaseError('format');
  }
  if (url.protocol !== 'https:') throw new ReleaseError('format');
  return url;
}

/**
 * GETして、本文をJSONとして読む。転送は自分で追い、転送先が別の置き場なら認証のヘッダーを送らない。
 *
 * @param http - 通信の相手と認証
 * @param url - 読むURL
 * @param accept - `accept`ヘッダー
 * @returns 読んだ値
 * @throws {ReleaseError} 接続できない、認証、見つからない、形が違うとき
 */
export async function getJson(http: ReleaseHttp, url: string, accept: string): Promise<unknown> {
  const signal = AbortSignal.timeout(RELEASE_TIMEOUT_MS);
  let target = httpsUrl(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let response: Response;
    let text: string;
    try {
      response = await http.fetch(target.href, {
        redirect: 'manual',
        signal,
        headers: {
          accept,
          'user-agent': 'mirune',
          ...(target.origin === http.authOrigin ? http.authHeaders : {}),
        },
      });
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location !== null) {
        target = httpsUrl(new URL(location, target).href);
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        throw new ReleaseError('auth', response.status);
      }
      if (response.status === 404) throw new ReleaseError('not_found', 404);
      if (!response.ok) throw new ReleaseError('network', response.status);
      if (Number(response.headers.get('content-length') ?? 0) > MAX_BYTES) {
        throw new ReleaseError('format');
      }
      text = await response.text();
    } catch (error) {
      if (error instanceof ReleaseError) throw error;
      // 元の例外はURLを含むことがあるので引き継がない
      throw new ReleaseError('network');
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ReleaseError('format');
    }
  }
  throw new ReleaseError('network');
}
