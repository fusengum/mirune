import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AdminModule from './lib/admin';

/*
 * すべての要求の前の守り（docs/design/plain-server.md §8）。
 */

const admin = vi.hoisted(
  (): {
    verdict: { ok: true; viewer: null } | { ok: false; status: 401 | 403; error: string };
  } => ({
    verdict: { ok: true, viewer: null },
  }),
);
vi.mock('./lib/admin', async (importOriginal) => ({
  ...(await importOriginal<typeof AdminModule>()),
  checkAdmin: () => Promise.resolve(admin.verdict),
}));

const { proxy } = await import('./proxy');

function request(
  path: string,
  init: { method?: string; headers?: Record<string, string>; cookie?: string } = {},
): NextRequest {
  const headers = new Headers({ host: '10.0.0.10:8730', ...init.headers });
  if (init.cookie !== undefined) headers.set('cookie', init.cookie);
  return new NextRequest(`http://10.0.0.10:8730${path}`, {
    method: init.method ?? 'GET',
    headers,
  });
}

const passed = (response: Response) => response.headers.get('x-middleware-next') === '1';

beforeEach(() => {
  admin.verdict = { ok: true, viewer: null };
});

describe('管理者だけの設定の変更', () => {
  it('標準ユーザーの設定の変更と読み取りは403、自分の設定は通す', async () => {
    admin.verdict = { ok: false, status: 403, error: 'admin_required' };
    const denied = await proxy(request('/api/settings/notify', { method: 'PUT' }));
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'admin_required' });
    expect((await proxy(request('/api/settings/notify'))).status).toBe(403);
    expect(passed(await proxy(request('/api/me/resolution', { method: 'PUT' })))).toBe(true);
  });

  it('画面からの更新の見込み・実行・復元は、標準ユーザーは403、別のサイトからは403', async () => {
    admin.verdict = { ok: false, status: 403, error: 'admin_required' };
    for (const path of [
      '/api/settings/update/plan',
      '/api/settings/update/apply',
      '/api/settings/update/rollback',
    ]) {
      expect((await proxy(request(path, { method: 'POST' }))).status, path).toBe(403);
      expect((await proxy(request(path))).status, path).toBe(403);
    }
    admin.verdict = { ok: true, viewer: null };
    const cross = await proxy(
      request('/api/settings/update/apply', {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site' },
      }),
    );
    expect(cross.status).toBe(403);
    expect(await cross.json()).toEqual({ error: 'cross_site' });
  });

  it('印のない要求は401', async () => {
    admin.verdict = { ok: false, status: 401, error: 'viewer_required' };
    expect((await proxy(request('/api/settings/rules', { method: 'POST' }))).status).toBe(401);
  });
});

describe('開ける経路と、別のサイトからの要求', () => {
  it('LANのアドレスで開ける。Tailscaleのヘッダーを付けても何も変わらない', async () => {
    expect(passed(await proxy(request('/guide')))).toBe(true);
    expect(
      passed(
        await proxy(
          request('/settings', {
            headers: { 'tailscale-user-login': 'someone@example.com', 'tailscale-user-name': 'x' },
          }),
        ),
      ),
    ).toBe(true);
  });

  it('別のサイトからの変更は403', async () => {
    const response = await proxy(
      request('/api/settings/notify', {
        method: 'PUT',
        headers: { 'sec-fetch-site': 'cross-site' },
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'cross_site' });
    expect(
      passed(
        await proxy(
          request('/api/settings/notify', {
            method: 'PUT',
            headers: { 'sec-fetch-site': 'same-origin' },
          }),
        ),
      ),
    ).toBe(true);
  });

  it('シリーズの連続再生の設定も、別のサイトからの変更は403', async () => {
    const response = await proxy(
      request('/api/me/series-playthrough', {
        method: 'PUT',
        headers: { 'sec-fetch-site': 'cross-site' },
      }),
    );
    expect(response.status).toBe(403);
  });

  it('LANのアドレスとTailscaleの名前で開ける。それ以外の名前とアドレスは、画面もAPIも421', async () => {
    for (const host of ['10.0.0.10:8730', 'mirune.local:8730', 'vm.tailnet-0000.ts.net']) {
      expect(passed(await proxy(request('/', { headers: { host } }))), host).toBe(true);
    }
    for (const host of ['tv.example.com', 'mirune.trycloudflare.com', '203.0.113.5:8730']) {
      const refused = await proxy(request('/', { headers: { host } }));
      expect(refused.status, host).toBe(421);
      expect(await refused.text()).toContain(host.replace(':8730', ''));
      expect((await proxy(request('/api/status', { headers: { host } }))).status).toBe(421);
    }
  });

  it('Hostを書き換えるプロキシと、Tailscale Funnelも421', async () => {
    for (const headers of [
      { 'x-forwarded-host': 'tv.example.com' },
      { 'sec-fetch-site': 'same-origin', referer: 'https://tv.example.com/' },
      { host: 'vm.tailnet-0000.ts.net', 'tailscale-funnel-request': '?1' },
    ] as Record<string, string>[]) {
      expect((await proxy(request('/guide', { headers }))).status).toBe(421);
    }
  });
});

describe('守りの対象', () => {
  it('画像の最適化（/_next/image）も対象', async () => {
    const { config } = await import('./proxy');
    const matcher = new RegExp(`^${config.matcher[0] ?? ''}$`);
    expect(matcher.test('/_next/image')).toBe(true);
    expect(matcher.test('/_next/static/chunks/a.js')).toBe(false);
  });
});

describe('ホーム画面に追加したアプリの起動', () => {
  it('起動の印があれば、始まりの演出を見た印を消し、印のないアドレスへ移す', async () => {
    const response = await proxy(
      request('/guide?launch=app&date=2026-12-07', { cookie: 'mirune_immersive_intro=1' }),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('http://10.0.0.10:8730/guide?date=2026-12-07');
    expect(response.headers.get('set-cookie')).toMatch(
      /mirune_immersive_intro=;.*Max-Age=0|mirune_immersive_intro=;.*Expires=Thu, 01 Jan 1970/i,
    );
  });

  it('印がなければそのまま通す', async () => {
    expect(passed(await proxy(request('/?launch=other')))).toBe(true);
  });
});
