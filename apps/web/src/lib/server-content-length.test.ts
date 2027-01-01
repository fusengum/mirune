import { createRequire } from 'node:module';
// createServerは名前付きの読み込みにしない（読み込み時の値が束縛され、前処理が包んだあとの値を見ないため）
import http, { get, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CONTENT_LENGTH_HINT } from './file-response';

/*
 * 本番の前処理 deploy/web/server-content-length.cjs の確かめ。
 * Next.jsはroute handlerのResponseからcontent-lengthを外し、Nodeの応答にはappendHeader/setHeaderで
 * ほかのヘッダーだけを写す（send-response.js）。前処理は、file-response.tsが添える印のヘッダーを
 * その段でcontent-lengthに戻す。ここでは本物のHTTPサーバーを、前処理を読み込んだあとの
 * http.createServerで立て、Next.jsと同じ順（ヘッダーを写す → 本体を複数回writeする）で返して確かめる。
 */

interface Preload {
  HINT: string;
  patchResponse: (res: ServerResponse) => ServerResponse;
  wrapListener: (
    listener: (req: IncomingMessage, res: ServerResponse) => void,
  ) => (req: IncomingMessage, res: ServerResponse) => void;
}

const require = createRequire(import.meta.url);
// 読み込んだ時点でhttp.createServerを包む（本番の`node -r`と同じ）
const preload = require('../../../../deploy/web/server-content-length.cjs') as Preload;

interface Fetched {
  status: number;
  headers: IncomingMessage['headers'];
  body: string;
}

function fetchRaw(port: number, path: string): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, path }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    }).on('error', reject);
  });
}

describe('server-content-length.cjs', () => {
  const servers: ReturnType<typeof http.createServer>[] = [];
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => {
              resolve();
            });
          }),
      ),
    );
  });

  async function listen(
    listener: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<number> {
    const server = http.createServer(listener);
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    return (server.address() as AddressInfo).port;
  }

  it('印のヘッダーはfile-response.tsと同じ名前', () => {
    expect(preload.HINT).toBe(CONTENT_LENGTH_HINT);
  });

  it('印のヘッダーをContent-Lengthに戻し、chunkedで送らない（本体を複数回に分けて書いても）', async () => {
    const port = await listen((req, res) => {
      // Next.jsのsendResponseと同じ：content-lengthは写されず、印だけが届く
      res.setHeader('content-type', 'video/mp4');
      res.appendHeader(preload.HINT, '10');
      res.flushHeaders();
      res.write('01234');
      res.end('56789');
    });
    const got = await fetchRaw(port, '/seg_00000.m4s');
    expect(got.status).toBe(200);
    expect(got.headers['content-length']).toBe('10');
    expect(got.headers['transfer-encoding']).toBeUndefined();
    expect(got.headers[preload.HINT]).toBeUndefined();
    expect(got.body).toBe('0123456789');
  });

  it('setHeaderで届いた印も、配列の値も戻す', async () => {
    const port = await listen((req, res) => {
      res.setHeader(preload.HINT, ['3']);
      res.end('abc');
    });
    const got = await fetchRaw(port, '/');
    expect(got.headers['content-length']).toBe('3');
    expect(got.body).toBe('abc');
  });

  it('印のない応答はそのまま（ストリームはchunked）', async () => {
    const port = await listen((req, res) => {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.write('#EXTM3U\n');
      res.end('#EXT-X-ENDLIST\n');
    });
    const got = await fetchRaw(port, '/index.m3u8');
    expect(got.headers['content-length']).toBeUndefined();
    expect(got.headers['transfer-encoding']).toBe('chunked');
    expect(got.body).toBe('#EXTM3U\n#EXT-X-ENDLIST\n');
  });

  it('createServerの引数がオプション付きでも受け手を包む', async () => {
    const server = http.createServer({ keepAlive: true }, (req, res) => {
      res.setHeader(preload.HINT, '2');
      res.end('ok');
    });
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const got = await fetchRaw((server.address() as AddressInfo).port, '/');
    expect(got.headers['content-length']).toBe('2');
  });
});
