import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HttpStatusError, downloadToFile, openStream } from './http-download';

let dir: string;
let server: Server;

const serve = async (handler: Parameters<typeof createServer>[1]): Promise<URL> => {
  server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mirune-download-'));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

describe('downloadToFile', () => {
  it('相手が接続を閉じる応答（mirakcの形）を最後まで書く', async () => {
    const body = Buffer.alloc(8 * 1024 * 1024, 0x47);
    const url = await serve((_req, res) => {
      res.writeHead(200, { connection: 'close', 'content-length': body.length });
      res.end(body);
    });
    const dest = join(dir, 'out.ts');
    await downloadToFile(url, dest);
    expect((await readFile(dest)).equals(body)).toBe(true);
  });

  it('書いた合計のバイト数をonBytesに渡す（取り出しの進み具合に使う）', async () => {
    const body = Buffer.alloc(4 * 1024 * 1024, 0x47);
    const url = await serve((_req, res) => {
      res.writeHead(200, { connection: 'close', 'content-length': body.length });
      res.end(body);
    });
    const totals: number[] = [];
    const dest = join(dir, 'out.ts');
    await downloadToFile(url, dest, undefined, (total) => totals.push(total));
    expect((await readFile(dest)).equals(body)).toBe(true);
    expect(totals.length).toBeGreaterThan(1);
    expect(totals.at(-1)).toBe(body.length);
    expect([...totals].sort((a, b) => a - b)).toEqual(totals);
  });

  it.each([204, 404, 500])('HTTP %iはHttpStatusError', async (status) => {
    const url = await serve((_req, res) => {
      res.writeHead(status);
      res.end();
    });
    await expect(downloadToFile(url, join(dir, 'out.ts'))).rejects.toMatchObject({
      name: HttpStatusError.name,
      status,
    });
  });

  it('本体の途中で切れたら失敗する', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': 1000 });
      res.write(Buffer.alloc(10));
      setTimeout(() => res.destroy(), 10);
    });
    await expect(downloadToFile(url, join(dir, 'out.ts'))).rejects.toThrow();
  });

  it('中止できる', async () => {
    const controller = new AbortController();
    const url = await serve((_req, res) => {
      res.writeHead(200, { 'content-length': 1000 });
      res.write(Buffer.alloc(10), () => {
        controller.abort();
      });
    });
    await expect(downloadToFile(url, join(dir, 'out.ts'), controller.signal)).rejects.toThrow();
  });
});

describe('openStream（無通信の時間切れ）', () => {
  it('相手が途中で何も送らなくなったら、時間切れで読みが失敗する', async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(188 * 10, 0x47));
      // 以後は何も送らず、閉じもしない
    });
    const stream = await openStream(url, undefined, undefined, 200);
    await expect(
      (async () => {
        for await (const chunk of stream) expect(chunk).toBeDefined();
      })(),
    ).rejects.toThrow();
  });
});
