import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { DownloadRequest } from '@mirune/shared/download';
import { StreamerError } from './streamer';
import { probeStreamerDownload, startStreamerDownload } from './streamer-download';

/* streamerの代わりのローカルのHTTPサーバーで、依頼の送り方、失敗の読み方、途中で切れたときの扱いを確かめる */

const servers: Server[] = [];
let received: unknown[] = [];

async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  received = [];
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

const request = (method: 'GET' | 'HEAD'): DownloadRequest & { method: 'GET' | 'HEAD' } => ({
  mediaId: 1,
  userId: 2,
  method,
  range: null,
  ifRange: null,
  source: 'broadcast',
  recorder: 'ch_1',
  recordId: 3,
});

const body = (method: 'GET'): DownloadRequest & { method: 'GET' } => ({
  ...request(method),
  method,
});

function readBody(req: Parameters<Parameters<typeof createServer>[1] & object>[0]) {
  return new Promise<unknown>((resolve) => {
    let text = '';
    req.on('data', (c: Buffer) => (text += c.toString()));
    req.on('end', () => {
      resolve(JSON.parse(text));
    });
  });
}

describe('startStreamerDownload', () => {
  it('依頼をJSONで送り、本体と、状態・ヘッダーをそのまま受け取る', async () => {
    const data = Buffer.alloc(100_000, 5);
    const url = await serve((req, res) => {
      void readBody(req).then((payload) => {
        received.push(payload);
        res.writeHead(206, {
          'content-type': 'video/mp2t',
          'content-length': data.length,
          'content-range': 'bytes 10-100009/200000',
          etag: '"x"',
        });
        res.end(data);
      });
    });
    const result = await startStreamerDownload(url, body('GET'));
    expect(result.status).toBe(206);
    expect(result.headers['content-range']).toBe('bytes 10-100009/200000');
    const chunks: Buffer[] = [];
    for await (const chunk of result.body as AsyncIterable<Buffer>) chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(data)).toBe(true);
    expect(received[0]).toMatchObject({
      method: 'GET',
      source: 'broadcast',
      recordId: 3,
      userId: 2,
    });
  });

  it('416は本体のない正常な応答として返す', async () => {
    const url = await serve((req, res) => {
      void readBody(req).then(() => res.writeHead(416, { 'content-range': 'bytes */5' }).end());
    });
    const result = await startStreamerDownload(url, body('GET'));
    expect(result.status).toBe(416);
    result.body.resume();
  });

  it.each([
    [503, 'too_many_downloads'],
    [409, 'still_recording'],
    [404, 'source_unavailable'],
    [404, 'ring_unreadable'],
  ])('HTTP %dのJSON（%s）はStreamerErrorにする', async (status, code) => {
    const url = await serve((req, res) => {
      void readBody(req).then(() =>
        res
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: code })),
      );
    });
    const error = await startStreamerDownload(url, body('GET')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StreamerError);
    expect((error as StreamerError).code).toBe(code);
  });

  it('想定外の応答とつながらない場合はunreachable', async () => {
    const url = await serve((req, res) => {
      void readBody(req).then(() => res.writeHead(500).end('x'));
    });
    const odd = await startStreamerDownload(url, body('GET')).catch((e: unknown) => e);
    expect((odd as StreamerError).code).toBe('unreachable');
    const down = await startStreamerDownload('http://127.0.0.1:9', body('GET')).catch(
      (e: unknown) => e,
    );
    expect((down as StreamerError).code).toBe('unreachable');
  });

  it('途中で接続が切れたら、本体の読みは失敗する（短いファイルを正常に終えない）', async () => {
    const url = await serve((req, res) => {
      void readBody(req).then(() => {
        res.writeHead(200, { 'content-length': 1_000_000 });
        res.write(Buffer.alloc(200_000, 1));
        setTimeout(() => res.destroy(), 20);
      });
    });
    const result = await startStreamerDownload(url, body('GET'));
    // webがブラウザへ流すのと同じ経路（Nodeのストリーム → Webのストリーム）で読む
    const web = Readable.toWeb(result.body) as unknown as ReadableStream<Uint8Array>;
    const reader = web.getReader();
    let failed = false;
    try {
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });
});

describe('probeStreamerDownload', () => {
  it('大きさ・範囲・ETagを読む。席がなければStreamerError', async () => {
    const url = await serve((req, res) => {
      void readBody(req).then((payload) => {
        received.push(payload);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 200,
            size: 7_520_000_000,
            start: 0,
            end: 7_519_999_999,
            etag: '"e"',
          }),
        );
      });
    });
    const probe = await probeStreamerDownload(url, { ...request('HEAD'), method: 'HEAD' });
    expect(probe).toEqual({
      status: 200,
      size: 7_520_000_000,
      start: 0,
      end: 7_519_999_999,
      etag: '"e"',
    });
    expect(received[0]).toMatchObject({ method: 'HEAD' });

    const busy = await serve((req, res) => {
      void readBody(req).then(() =>
        res
          .writeHead(503, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: 'too_many_downloads' })),
      );
    });
    const error = await probeStreamerDownload(busy, { ...request('HEAD'), method: 'HEAD' }).catch(
      (e: unknown) => e,
    );
    expect((error as StreamerError).code).toBe('too_many_downloads');
  });
});
