import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStreamerServer } from './server';
import { type SessionStarter, SessionManager, StreamerFailure } from './sessions';

let base: string;
let archive: string;
let server: Server;
let url: string;
let manager: SessionManager;

const starter: SessionStarter = ({ outDir, request }) => {
  // 置き場の外はstarter（本物はresolveExistingFileInside）が断る
  if (request.source === 'converted' && request.path.startsWith('/etc')) {
    return Promise.reject(new StreamerFailure('invalid_path', '置き場の外'));
  }
  void Promise.all([
    writeFile(join(outDir, 'init.mp4'), 'init'),
    writeFile(join(outDir, 'seg_00000.m4s'), 'seg'),
    writeFile(
      join(outDir, 'master.m3u8'),
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="hvc1,mp4a.40.2"\nindex.m3u8\n',
    ),
    writeFile(
      join(outDir, 'index.m3u8'),
      '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6.0,\nseg_00000.m4s\n',
    ),
  ]);
  let finish: (result: { ok: boolean; message: string }) => void = () => undefined;
  const done = new Promise<{ ok: boolean; message: string }>((resolve) => {
    finish = resolve;
  });
  const initial = {
    originSec: request.startSec,
    readableSec: null,
    recording: false,
    delaySec: null,
    reader: 'file',
    codec: 'hevc',
  } as const;
  return Promise.resolve({
    process: {
      done,
      stop: () => {
        finish({ ok: true, message: '' });
      },
    },
    initial,
    poll: () => Promise.resolve(initial),
  });
};

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'mirune-streamer-http-')));
  archive = join(base, 'archive');
  await mkdir(join(archive, 'c'), { recursive: true });
  await mkdir(join(base, 'hls'));
  await writeFile(join(archive, 'c', 'a.ts'), 'ts');
  const log = pino({ level: 'silent' });
  manager = new SessionManager({
    hlsDir: join(base, 'hls'),
    maxSessions: 1,
    idleMs: 60_000,
    start: starter,
    log,
    pollMs: 5,
  });
  server = createStreamerServer(manager, log);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await manager.stopAll();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(base, { recursive: true, force: true });
});

const body = (mediaId: number, path: string) => ({
  source: 'converted',
  mediaId,
  path,
  resolution: '1080p',
  sourceHeight: 1080,
  startSec: 0,
  codecs: ['hevc', 'h264'],
});

const post = (path: string, body?: unknown) =>
  fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('streamerのHTTP', () => {
  it('開始 → touch → 終了、終了は何度でも204', async () => {
    const started = await post('/sessions', body(1, join(archive, 'c', 'a.ts')));
    expect(started.status).toBe(201);
    const { sessionId } = (await started.json()) as { sessionId: string };

    expect((await post(`/sessions/${sessionId}/touch`)).status).toBe(204);
    expect((await fetch(`${url}/sessions/${sessionId}`, { method: 'DELETE' })).status).toBe(204);
    expect((await fetch(`${url}/sessions/${sessionId}`, { method: 'DELETE' })).status).toBe(204);
    expect((await post(`/sessions/${sessionId}/touch`)).status).toBe(404);
  });

  it('GET /sessions/:id はいまの状態を返す。知らないセッションは404', async () => {
    const started = await post('/sessions', body(1, join(archive, 'c', 'a.ts')));
    const created = (await started.json()) as { sessionId: string; originSec: number };
    expect(created.originSec).toBe(0);
    const info = await fetch(`${url}/sessions/${created.sessionId}`);
    expect(info.status).toBe(200);
    expect(await info.json()).toMatchObject({ reader: 'file', recording: false });
    expect((await fetch(`${url}/sessions/00000000-0000-4000-8000-0000000000ff`)).status).toBe(404);
  });

  it('上限は503 too_many_sessions', async () => {
    const path = join(archive, 'c', 'a.ts');
    expect((await post('/sessions', body(1, path))).status).toBe(201);
    const second = await post('/sessions', body(2, path));
    expect(second.status).toBe(503);
    expect(await second.json()).toMatchObject({ error: 'too_many_sessions' });
  });

  it('置き場の外のパスは400 invalid_path', async () => {
    const response = await post('/sessions', body(1, '/etc/passwd'));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_path' });
  });

  it('形の悪い依頼は400 invalid_request', async () => {
    expect((await post('/sessions', { mediaId: 'x' })).status).toBe(400);
    const broken = await fetch(`${url}/sessions`, { method: 'POST', body: '{' });
    expect(broken.status).toBe(400);
    expect((await fetch(`${url}/sessions/..%2Fetc`, { method: 'DELETE' })).status).toBe(400);
  });

  it('healthと、知らない道は404', async () => {
    const health = await fetch(`${url}/health`);
    expect(await health.json()).toEqual({ status: 'ok', sessions: 0 });
    expect((await fetch(`${url}/nothing`)).status).toBe(404);
  });
});
