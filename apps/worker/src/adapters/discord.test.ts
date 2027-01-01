import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DiscordError,
  type DiscordMessage,
  buildDiscordPayload,
  sendDiscordWebhook,
} from './discord';

const message: DiscordMessage = {
  title: '変換に失敗しました',
  description: '「@everyone 番組」の変換に失敗した',
  severity: 'error',
  at: new Date('2026-11-07T04:00:00Z'),
};

describe('buildDiscordPayload', () => {
  it('メンションを無効にし、重さの異なる色を付ける', () => {
    const payload = buildDiscordPayload(message) as {
      allowed_mentions: { parse: string[] };
      embeds: { title: string; color: number; timestamp: string }[];
    };
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.embeds[0]).toMatchObject({
      title: '変換に失敗しました',
      timestamp: '2026-11-07T04:00:00.000Z',
    });
    expect(payload.embeds[0]?.color).not.toBe(
      (buildDiscordPayload({ ...message, severity: 'info' }) as typeof payload).embeds[0]?.color,
    );
  });

  it('長すぎる本文はDiscordの上限で切る', () => {
    const payload = buildDiscordPayload({ ...message, description: 'あ'.repeat(5000) }) as {
      embeds: { description: string }[];
    };
    expect(payload.embeds[0]?.description).toHaveLength(4096);
  });
});

describe('sendDiscordWebhook', () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => {
      if (server === undefined) resolve();
      else
        server.close(() => {
          resolve();
        });
    });
    server = undefined;
  });

  async function listen(
    handler: (
      request: IncomingMessage,
      body: string,
    ) => { status: number; headers?: Record<string, string> },
  ) {
    const received: { url: string | undefined; body: string }[] = [];
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        received.push({ url: request.url, body });
        const { status, headers } = handler(request, body);
        response.writeHead(status, headers);
        response.end();
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}/api/webhooks/123/secret-token`, received };
  }

  it('JSONをPOSTする', async () => {
    const { url, received } = await listen(() => ({ status: 204 }));
    await sendDiscordWebhook(url, message);
    expect(received).toHaveLength(1);
    expect(received[0]?.url).toBe('/api/webhooks/123/secret-token');
    expect(JSON.parse(received[0]?.body ?? '{}')).toMatchObject({ username: 'Mirune' });
  });

  it('429はDiscordが指定した待ちを持つ。再試行できる', async () => {
    const { url } = await listen(() => ({ status: 429, headers: { 'retry-after': '2' } }));
    const error = await sendDiscordWebhook(url, message).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DiscordError);
    expect((error as DiscordError).options).toMatchObject({ status: 429, retryAfterMs: 2000 });
    expect((error as DiscordError).options.permanent).toBeUndefined();
  });

  it('404など4xxは再試行しても変わらないものとしてpermanentにする', async () => {
    const { url } = await listen(() => ({ status: 404 }));
    const error = (await sendDiscordWebhook(url, message).catch((e: unknown) => e)) as DiscordError;
    expect(error.options).toMatchObject({ status: 404, permanent: true });
  });

  it('5xxは再試行できる', async () => {
    const { url } = await listen(() => ({ status: 503 }));
    const error = (await sendDiscordWebhook(url, message).catch((e: unknown) => e)) as DiscordError;
    expect(error.options.permanent).toBe(false);
  });

  it('エラーのメッセージにURL（トークン）を入れない', async () => {
    const { url } = await listen(() => ({ status: 500 }));
    const failed = (await sendDiscordWebhook(url, message).catch((e: unknown) => e)) as Error;
    expect(failed.message).not.toContain('secret-token');
    // つながらない場合も
    const down = (await sendDiscordWebhook(
      'http://127.0.0.1:1/api/webhooks/9/secret-token',
      message,
      {
        timeoutMs: 1000,
      },
    ).catch((e: unknown) => e)) as Error;
    expect(down).toBeInstanceOf(DiscordError);
    expect(down.message).not.toContain('secret-token');
    expect(down.message).not.toContain('127.0.0.1');
  });
});
