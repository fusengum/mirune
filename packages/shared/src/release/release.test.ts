import { describe, expect, it, vi } from 'vitest';
import { parseReleaseConfig } from './config';
import { ReleaseError } from './error';
import type { FetchLike } from './http';
import { createReleaseSource, releaseSourceId } from './source';
import { compareVersions, isNewerVersion, isUpdatable, versionOfTag } from './version';

const manifest = {
  version: '0.12.0',
  tag: 'v0.12.0',
  minUpdateFrom: '0.11.0',
  hashes: { mirakc: 'a', tunerPc: 'b', windowsHost: 'c' },
  beforeUpdate: '',
};

/** URLごとの作り物の応答を返し、要求を記録するfetch */
function fakeFetch(routes: Record<string, unknown>) {
  const requests: { url: string; headers: Record<string, string> }[] = [];
  const fetch: FetchLike = (url, init) => {
    requests.push({ url, headers: init.headers as Record<string, string> });
    const route = routes[url];
    if (route === undefined) return Promise.resolve(new Response('', { status: 404 }));
    if (route instanceof Response) return Promise.resolve(route.clone());
    return Promise.resolve(Response.json(route));
  };
  return { fetch, requests };
}

describe('バージョンの比較', () => {
  it('数として比べ、-dev+…は元のバージョンとして扱う', () => {
    expect(compareVersions('0.12.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions('0.12.0-dev+abc123.dirty', '0.12.0')).toBe(0);
    expect(compareVersions('dev', '0.12.0')).toBeNull();
    expect(isNewerVersion('0.12.1', '0.12.0')).toBe(true);
    expect(isNewerVersion('0.12.0', 'dev')).toBe(false);
    expect(isNewerVersion(undefined, '0.12.0')).toBe(false);
    expect(versionOfTag('v1.2.3')).toBe('1.2.3');
    expect(versionOfTag('v1.2.3-rc.1')).toBeNull();
    expect(isUpdatable('0.11.0', manifest)).toBe(true);
    expect(isUpdatable('0.10.5', manifest)).toBe(false);
  });
});

describe('取得元の設定', () => {
  it('noneか未指定なら確認しない', () => {
    expect(parseReleaseConfig({})).toBeNull();
    expect(parseReleaseConfig({ MIRUNE_RELEASE_PROVIDER: 'none' })).toBeNull();
  });

  it.each([
    { MIRUNE_RELEASE_PROVIDER: 'svn', MIRUNE_RELEASE_REPO: 'a/b' },
    { MIRUNE_RELEASE_PROVIDER: 'github', MIRUNE_RELEASE_REPO: 'a/..' },
    { MIRUNE_RELEASE_PROVIDER: 'github', MIRUNE_RELEASE_REPO: 'a/b?x=1' },
    { MIRUNE_RELEASE_PROVIDER: 'gitlab', MIRUNE_RELEASE_REPO: 'a/b' },
    {
      MIRUNE_RELEASE_PROVIDER: 'gitlab',
      MIRUNE_RELEASE_REPO: 'a/b',
      MIRUNE_RELEASE_BASE_URL: 'http://gitlab.example.com',
    },
  ])('正しくない指定（httpを含む）は断る：%o', (env) => {
    expect(() => parseReleaseConfig(env)).toThrow(ReleaseError);
  });

  it('指紋は取得元で変わり、トークンでは変わらない', () => {
    const a = { provider: 'github', repo: 'owner/a' } as const;
    expect(releaseSourceId(a)).toBe(releaseSourceId({ ...a, token: 't' }));
    expect(releaseSourceId(a)).not.toBe(releaseSourceId({ ...a, repo: 'owner/b' }));
  });
});

describe('GitHub', () => {
  const api = 'https://api.github.com/repos/owner/mirune/releases/latest';
  const release = {
    tag_name: 'v0.12.0',
    body: '変更',
    html_url: 'https://github.com/owner/mirune/releases/tag/v0.12.0',
    published_at: '2026-12-30T00:00:00Z',
    assets: [
      {
        name: 'release.json',
        url: 'https://api.github.com/repos/owner/mirune/releases/assets/1',
        browser_download_url: 'https://github.com/owner/mirune/releases/download/release.json',
      },
    ],
  };

  it('最新のリリースと目録を読む', async () => {
    const { fetch } = fakeFetch({
      [api]: release,
      'https://github.com/owner/mirune/releases/download/release.json': manifest,
    });
    const source = createReleaseSource({ provider: 'github', repo: 'owner/mirune' }, fetch);
    const info = await source.latest();
    expect(info).toMatchObject({ version: '0.12.0', notes: '変更' });
    await expect(source.manifest(info!)).resolves.toEqual(manifest);
  });

  it('下書きと先行版は除く', async () => {
    for (const flag of ['draft', 'prerelease']) {
      const { fetch } = fakeFetch({ [api]: { ...release, [flag]: true } });
      const source = createReleaseSource({ provider: 'github', repo: 'owner/mirune' }, fetch);
      await expect(source.latest()).resolves.toBeNull();
    }
  });

  it('トークンは取得元にのみ送り、転送先の別の置き場には送らない', async () => {
    const asset = release.assets[0]!.url;
    const { fetch, requests } = fakeFetch({
      [api]: release,
      [asset]: new Response(null, {
        status: 302,
        headers: { location: 'https://files.example.com/release.json' },
      }),
      'https://files.example.com/release.json': manifest,
    });
    const source = createReleaseSource(
      { provider: 'github', repo: 'owner/mirune', token: 'secret' },
      fetch,
    );
    await source.manifest((await source.latest())!);
    expect(requests.map((r) => r.headers.authorization)).toEqual([
      'Bearer secret',
      'Bearer secret',
      undefined,
    ]);
  });

  it('失敗は種類にする。例外の文にトークンとURLを含めない', async () => {
    const source = (status: number) =>
      createReleaseSource(
        { provider: 'github', repo: 'owner/mirune', token: 'secret' },
        fakeFetch({ [api]: new Response('', { status }) }).fetch,
      );
    await expect(source(401).latest()).rejects.toMatchObject({ kind: 'auth' });
    await expect(source(404).latest()).rejects.toMatchObject({ kind: 'not_found' });
    await expect(source(500).latest()).rejects.toMatchObject({ kind: 'network' });
    const broken = createReleaseSource(
      { provider: 'github', repo: 'owner/mirune', token: 'secret' },
      vi.fn(() => Promise.reject(new Error('secret https://api.github.com/x'))),
    );
    const error = await broken.latest().catch((e: unknown) => e as Error);
    expect((error as Error).message).not.toMatch(/secret|https/);
    expect((error as Error).cause).toBeUndefined();
  });
});

describe('GitLab', () => {
  const list = 'https://gitlab.example.com/api/v4/projects/group%2Fmirune/releases?per_page=10';
  const config = {
    provider: 'gitlab',
    baseUrl: 'https://gitlab.example.com',
    repo: 'group/mirune',
    token: 'secret',
  } as const;
  const rel = (tag: string, extra: object = {}) => ({
    tag_name: tag,
    description: tag,
    assets: {
      links: [{ name: 'release.json', url: `https://gitlab.example.com/${tag}/release.json` }],
    },
    ...extra,
  });

  it('vX.Y.Zの形で最も新しいものを選び、先行版と公開前のものを除く', async () => {
    const { fetch, requests } = fakeFetch({
      [list]: [
        rel('v0.9.0'),
        rel('v0.13.0-rc.1'),
        rel('v0.14.0', { upcoming_release: true }),
        rel('v0.12.0'),
      ],
      'https://gitlab.example.com/v0.12.0/release.json': manifest,
    });
    const source = createReleaseSource(config, fetch);
    const info = await source.latest();
    expect(info?.version).toBe('0.12.0');
    await source.manifest(info!);
    expect(requests.every((r) => r.headers['private-token'] === 'secret')).toBe(true);
  });

  it('リリースがなければnull。目録がないか、httpのURLなら形の違い', async () => {
    const empty = createReleaseSource(config, fakeFetch({ [list]: [] }).fetch);
    await expect(empty.latest()).resolves.toBeNull();
    const source = createReleaseSource(config, fakeFetch({}).fetch);
    const info = {
      version: '0.12.0',
      tag: 'v0.12.0',
      publishedAt: null,
      notes: '',
      pageUrl: null,
      assets: [],
    };
    await expect(source.manifest(info)).rejects.toMatchObject({ kind: 'format' });
    await expect(
      source.manifest({
        ...info,
        assets: [{ name: 'release.json', url: 'http://gitlab.example.com/release.json' }],
      }),
    ).rejects.toMatchObject({ kind: 'format' });
  });
});
