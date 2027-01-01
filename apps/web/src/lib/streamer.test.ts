import { describe, expect, it } from 'vitest';
import type { StartSessionRequest } from '@mirune/shared/playback';
import {
  StreamerError,
  endStreamerSession,
  getStreamerSessionInfo,
  startStreamerSession,
  touchStreamerSession,
} from './streamer';

const ID = '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a11';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const urlOf = (input: Parameters<typeof fetch>[0]): string =>
  input instanceof Request ? input.url : input.toString();

const request = (mediaId = 1): StartSessionRequest => ({
  source: 'converted',
  mediaId,
  path: '/srv/a.ts',
  resolution: '1080p',
  sourceHeight: 1080,
  startSec: 0,
  codecs: ['hevc', 'h264'],
});

const started = {
  sessionId: ID,
  originSec: 12.5,
  readableSec: null,
  recording: false,
  delaySec: null,
  reader: 'file',
  codec: 'hevc',
};

const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof StreamerError ? error.code : 'other';
  }
};

describe('startStreamerSession', () => {
  it('依頼を送って、セッションIDと開始時の状態を返す', async () => {
    let seen: { url: string; body: unknown } | undefined;
    const fetchImpl: typeof fetch = (input, init) => {
      seen = { url: urlOf(input), body: JSON.parse(init?.body as string) };
      return Promise.resolve(json(201, started));
    };
    await expect(
      startStreamerSession('http://worker:9100', request(3), fetchImpl),
    ).resolves.toEqual(started);
    expect(seen).toEqual({ url: 'http://worker:9100/sessions', body: request(3) });
  });

  it('streamerのエラーコードをそのまま持ち上げる', async () => {
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(json(503, { error: 'too_many_sessions', message: 'x' }));
    expect(await code(startStreamerSession('http://w', request(), fetchImpl))).toBe(
      'too_many_sessions',
    );
  });

  it('つながらない・想定外の応答はunreachable', async () => {
    const down: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    expect(await code(startStreamerSession('http://w', request(), down))).toBe('unreachable');
    const odd: typeof fetch = () => Promise.resolve(new Response('oops', { status: 500 }));
    expect(await code(startStreamerSession('http://w', request(), odd))).toBe('unreachable');
  });
});

describe('touchStreamerSession / endStreamerSession', () => {
  it('touchは204でtrue、404でfalse', async () => {
    const ok: typeof fetch = () => Promise.resolve(new Response(null, { status: 204 }));
    const gone: typeof fetch = () => Promise.resolve(json(404, { error: 'not_found' }));
    expect(await touchStreamerSession('http://w', ID, ok)).toBe(true);
    expect(await touchStreamerSession('http://w', ID, gone)).toBe(false);
  });

  it('endはDELETEを送る', async () => {
    let seen: { url: string; method: string | undefined } | undefined;
    const fetchImpl: typeof fetch = (input, init) => {
      seen = { url: urlOf(input), method: init?.method };
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    await endStreamerSession('http://w:9100', ID, fetchImpl);
    expect(seen).toEqual({ url: `http://w:9100/sessions/${ID}`, method: 'DELETE' });
  });
});

describe('getStreamerSessionInfo', () => {
  const info = {
    originSec: 3,
    readableSec: 90,
    recording: true,
    delaySec: 12,
    reader: 'ring',
    codec: 'h264',
  };

  it('いまの状態を返す。知らないセッションはnull', async () => {
    const ok: typeof fetch = () => Promise.resolve(json(200, info));
    await expect(getStreamerSessionInfo('http://w', ID, ok)).resolves.toEqual(info);
    const gone: typeof fetch = () => Promise.resolve(json(404, { error: 'not_found' }));
    await expect(getStreamerSessionInfo('http://w', ID, gone)).resolves.toBeNull();
  });

  it('形が違う応答はunreachable', async () => {
    const odd: typeof fetch = () => Promise.resolve(json(200, { nothing: true }));
    expect(await code(getStreamerSessionInfo('http://w', ID, odd))).toBe('unreachable');
  });
});
