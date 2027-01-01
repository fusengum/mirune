import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { loadEnv, workerRoles } from '@mirune/shared/env';
import { roleStarters } from './index';

/*
 * 単体テストでは本物のRedisにつながない。streamerは起動時にRedis（設定画面で選んだエンコーダーの読み出し、
 * 変換中の数の書き込み）を使うので、使う分だけの作り物に差し替える
 */
vi.mock('@mirune/shared/queue', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const fakeRedis = {
    hgetall: () => Promise.resolve({}),
    set: () => Promise.resolve('OK'),
    del: () => Promise.resolve(0),
    quit: () => Promise.resolve('OK'),
  };
  return { ...actual, createRedisConnection: () => fakeRedis };
});

// Redisの先は、つながらないところにしておく（作り物に差し替え損ねたら、手元の開発用のRedisを拾わずに失敗する）
const workerEnv = (roles: string, extra: Record<string, string> = {}) =>
  loadEnv('worker', { REDIS_URL: 'redis://127.0.0.1:9', MIRUNE_ROLES: roles, ...extra });

describe('roleStarters', () => {
  it('すべての役割に起動処理がある', () => {
    expect(Object.keys(roleStarters).sort()).toEqual([...workerRoles].sort());
  });

  it('coordinatorは環境変数が足りなければ起動しない', () => {
    const env = workerEnv('encoder');
    expect(() =>
      roleStarters.coordinator({ env, workerName: 'test', log: pino({ level: 'silent' }) }),
    ).toThrow(/環境変数/);
  });

  it('encoderは変換の道具が揃わなければ、何もせず起動を見送る', async () => {
    const running = await roleStarters.encoder({
      env: workerEnv('encoder', { MIRUNE_BIN_NVENCC: '/nonexistent/nvencc' }),
      workerName: 'test',
      log: pino({ level: 'silent' }),
    });
    await expect(running.stop()).resolves.toBeUndefined();
  });

  it('streamerは起動して止められる', async () => {
    const hlsDir = await mkdtemp(join(tmpdir(), 'mirune-hls-'));
    try {
      const running = await roleStarters.streamer({
        env: workerEnv('streamer', {
          MIRUNE_HLS_DIR: hlsDir,
          MIRUNE_STREAMER_PORT: '0',
          MIRUNE_BIN_FFMPEG: fileURLToPath(new URL('../testing/fake-bin/ffmpeg', import.meta.url)),
        }),
        workerName: 'test',
        log: pino({ level: 'silent' }),
      });
      await expect(running.stop()).resolves.toBeUndefined();
    } finally {
      await rm(hlsDir, { recursive: true, force: true });
    }
  });

  it('streamerはffmpegがなければ、何もせず起動を見送る', async () => {
    const running = await roleStarters.streamer({
      env: workerEnv('streamer', { MIRUNE_BIN_FFMPEG: '/nonexistent/ffmpeg' }),
      workerName: 'test',
      log: pino({ level: 'silent' }),
    });
    await expect(running.stop()).resolves.toBeUndefined();
  });
});
