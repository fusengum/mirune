/**
 * 大きな本体をHTTPでファイルへ落とす。
 *
 * fetch（undici）は、相手が接続を閉じたときに読み手が追いついていないと内部のassertが例外になり、プロセスごと落ちる。
 * mirakcは`connection: close`で返すので、書き込みが遅いと起きる。ここではnode:httpを使う。
 * 外部コマンドは呼ばない。
 *
 * @module
 */
import { createWriteStream } from 'node:fs';
import { type IncomingMessage, get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * 無通信の時間切れ（ミリ秒）。mirakcの記録のストリームは、ディスクから読んで途切れなく送る。通常の止まりは秒の単位で、
 * 読み手（エンコーダー、ディスクへの書き込み）の遅れで読みを止めても、数十秒に収まる。それを大きく超えて何も届かないのは、
 * 相手か経路が固まっている。固まったままジョブが進まなくなるのを避け、2分で切って失敗にする
 */
export const HTTP_IDLE_TIMEOUT_MS = 120_000;

/** 2xx以外（と204）のHTTPの応答 */
export class HttpStatusError extends Error {
  /**
   * @param status HTTPのステータス
   */
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
    this.name = 'HttpStatusError';
  }
}

/**
 * GETして、応答のヘッダーが届いたところで返す
 *
 * @param url 取得するURL
 * @param signal 中断のシグナル
 * @param headers 追加するリクエストヘッダー
 * @param idleMs 無通信の時間切れ（ミリ秒）
 * @returns 応答（本体はまだ読んでいない）
 */
function open(
  url: URL,
  signal: AbortSignal | undefined,
  headers: Record<string, string> | undefined,
  idleMs: number,
): Promise<IncomingMessage> {
  const get = url.protocol === 'https:' ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    const request = get(
      url,
      {
        ...(signal === undefined ? {} : { signal }),
        ...(headers === undefined ? {} : { headers }),
      },
      resolve,
    );
    request.on('error', reject);
    request.setTimeout(idleMs, () => {
      request.destroy(new Error(`無通信が${idleMs / 1000}秒続いた`));
    });
  });
}

/**
 * 2xxの本体を、読むためのストリームで返す（終わりのないストリームにも使える）。
 * 読み手が止める（destroy）ときは、返したストリームをdestroyする（接続も閉じる）
 *
 * @param url 取得するURL
 * @param signal 中断のシグナル
 * @param headers 追加するリクエストヘッダー
 * @param idleMs 無通信の時間切れ（ミリ秒）。テストで短くする
 * @returns 応答のストリーム
 * @throws 204と2xx以外のとき、{@link HttpStatusError}
 */
export async function openStream(
  url: URL,
  signal?: AbortSignal,
  headers?: Record<string, string>,
  idleMs: number = HTTP_IDLE_TIMEOUT_MS,
): Promise<IncomingMessage> {
  const response = await open(url, signal, headers, idleMs);
  const status = response.statusCode ?? 0;
  if (status === 204 || status < 200 || status >= 300) {
    response.resume();
    throw new HttpStatusError(status);
  }
  return response;
}

/**
 * 2xxの本体をdestに書く。途中で切れたら失敗する
 *
 * @param url 取得するURL
 * @param dest 書き込み先のファイルのパス
 * @param signal 中断のシグナル
 * @param onBytes 書いた合計のバイト数を受ける関数。受け取るたびに呼ぶ（間引くのは呼び出し側）
 * @param headers 追加するリクエストヘッダー
 * @throws 204と2xx以外のとき、{@link HttpStatusError}
 */
export async function downloadToFile(
  url: URL,
  dest: string,
  signal?: AbortSignal,
  onBytes?: (total: number) => void,
  headers?: Record<string, string>,
): Promise<void> {
  const response = await openStream(url, signal, headers);
  const options = signal === undefined ? {} : { signal };
  if (onBytes === undefined) {
    await pipeline(response, createWriteStream(dest), options);
    return;
  }
  let total = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      onBytes(total);
      callback(null, chunk);
    },
  });
  await pipeline(response, count, createWriteStream(dest), options);
}
