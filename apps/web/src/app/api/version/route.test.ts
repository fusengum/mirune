import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** 環境変数を置いたうえで、routeを読み直して応答の本文を返す */
async function get(version: string | undefined): Promise<unknown> {
  vi.stubEnv('MIRUNE_VERSION', version);
  vi.stubEnv('NEXT_PUBLIC_MIRUNE_BUILD', 'build-1');
  const { GET } = await import('./route');
  return GET().json();
}

describe('GET /api/version', () => {
  it('画面のビルドとバージョンを返す', async () => {
    expect(await get('0.12.0')).toEqual({ build: 'build-1', version: '0.12.0' });
  });

  it('バージョンを焼き込んでいなければdev', async () => {
    expect(await get(undefined)).toEqual({ build: 'build-1', version: 'dev' });
  });
});
