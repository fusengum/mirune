import { describe, expect, it } from 'vitest';
import { checkAddress, hostName, isAllowedHost, isCrossSiteChange } from './request-guard';

const headers = (values: Record<string, string>) => new Headers(values);

describe('別のサイトからの変更（isCrossSiteChange）', () => {
  it('GET・HEAD・OPTIONSは見ない', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      expect(isCrossSiteChange(method, headers({ 'sec-fetch-site': 'cross-site' }))).toBe(false);
    }
  });

  it('Sec-Fetch-Siteがあれば、same-originとnoneのみ通す', () => {
    expect(isCrossSiteChange('POST', headers({ 'sec-fetch-site': 'same-origin' }))).toBe(false);
    expect(isCrossSiteChange('PUT', headers({ 'sec-fetch-site': 'none' }))).toBe(false);
    expect(isCrossSiteChange('POST', headers({ 'sec-fetch-site': 'cross-site' }))).toBe(true);
    // 同じLANの別の名前（same-site）も断る
    expect(isCrossSiteChange('DELETE', headers({ 'sec-fetch-site': 'same-site' }))).toBe(true);
  });

  it('Sec-Fetch-SiteがなければOriginとHostを比べる（古いブラウザ）', () => {
    expect(
      isCrossSiteChange(
        'POST',
        headers({ origin: 'http://192.0.2.10:8730', host: '192.0.2.10:8730' }),
      ),
    ).toBe(false);
    expect(
      isCrossSiteChange(
        'POST',
        headers({ origin: 'https://evil.example', host: '192.0.2.10:8730' }),
      ),
    ).toBe(true);
    // 前に置いたプロキシがHostを書き換えたときは、X-Forwarded-Hostと比べる
    expect(
      isCrossSiteChange(
        'POST',
        headers({
          origin: 'https://tv.example.com',
          host: '192.0.2.10:8730',
          'x-forwarded-host': 'tv.example.com',
        }),
      ),
    ).toBe(false);
    expect(isCrossSiteChange('POST', headers({ origin: 'null', host: '192.0.2.10:8730' }))).toBe(
      true,
    );
  });

  it('Originもなければ、Refererで比べる', () => {
    expect(
      isCrossSiteChange(
        'POST',
        headers({ referer: 'http://192.0.2.10:8730/settings', host: '192.0.2.10:8730' }),
      ),
    ).toBe(false);
    expect(
      isCrossSiteChange(
        'POST',
        headers({ referer: 'https://evil.example/x', host: '192.0.2.10:8730' }),
      ),
    ).toBe(true);
  });

  it('どれもなければ通す（curlや管理コマンド）', () => {
    expect(isCrossSiteChange('POST', headers({ host: '127.0.0.1:8730' }))).toBe(false);
  });
});

describe('Hostの確認（DNSの付け替えの守り）', () => {
  it('名前だけを取り出す（小文字、ポートと末尾の点を外す、IPv6の角かっこ）', () => {
    expect(hostName('TV.Example.com:443')).toBe('tv.example.com');
    expect(hostName('mirune.local.')).toBe('mirune.local');
    expect(hostName('[fd00::1]:8730')).toBe('fd00::1');
    expect(hostName('a b')).toBeNull();
    expect(hostName('x:port')).toBeNull();
  });

  it('プライベートのIPアドレス・LANの名前・Tailscaleの名前だけを通す', () => {
    for (const name of [
      '10.0.0.10',
      '172.31.0.10',
      '192.168.0.10',
      '169.254.0.10',
      '127.0.0.1',
      // Tailscaleが端末に割り当てるアドレス
      '100.64.0.10',
      'fd7a:115c:a1e0::10',
      'fd00::1',
      'fe80::1',
      '::1',
      'localhost',
      'app.localhost',
      'mirune',
      'mirune.local',
      'recorder.lan',
      'box.home.arpa',
      'tv.internal',
      'vm.tailnet-0000.ts.net',
    ]) {
      expect(isAllowedHost(name), name).toBe(true);
    }
    for (const name of [
      // グローバルのIPアドレス（ルーターのポート転送）。Mirune全体で例に使う192.0.2.xもLANのアドレスではない
      '192.0.2.10',
      '203.0.113.5',
      '172.32.0.10',
      '100.128.0.10',
      '::ffff:203.0.113.5',
      '2001:db8::1',
      'evil.example',
      'mirune.example.com',
      'mirune.trycloudflare.com',
      'ts.net',
      'ts.net.evil.com',
      'evilts.net',
      'local.evil.com',
    ]) {
      expect(isAllowedHost(name), name).toBe(false);
    }
  });
});

describe('LANとTailscaleからのみ開ける（checkAddress）', () => {
  const check = (values: Record<string, string>) => checkAddress(headers(values));
  const refused = (name: string) => ({ ok: false, name });

  it('LANのアドレスとTailscaleの名前は通す。ほかの名前と、読めない値は断る', () => {
    expect(check({ host: '10.0.0.10:8730' })).toEqual({ ok: true });
    expect(check({ host: '[fd00::1]:8730' })).toEqual({ ok: true });
    expect(check({ host: 'vm.tailnet-0000.ts.net' })).toEqual({ ok: true });
    expect(check({})).toEqual({ ok: true });
    expect(check({ host: 'tv.example.com:443' })).toEqual(refused('tv.example.com'));
    expect(check({ host: '203.0.113.5:8730' })).toEqual(refused('203.0.113.5'));
    expect(check({ host: 'bad host' }).ok).toBe(false);
  });

  it('プロキシがHostを書き換えても、X-Forwarded-Hostの元の名前で断る', () => {
    const host = '127.0.0.1:8730';
    expect(check({ host, 'x-forwarded-host': 'tv.example.com' })).toEqual(
      refused('tv.example.com'),
    );
    expect(check({ host, 'x-forwarded-host': 'mirune.local, tv.example.com' })).toEqual(
      refused('tv.example.com'),
    );
    // tailscale serveは、開いた名前をそのまま付ける
    const name = 'vm.tailnet-0000.ts.net';
    expect(check({ host: name, 'x-forwarded-host': name })).toEqual({ ok: true });
  });

  it('プロキシがHostだけを書き換えても、同じサイトからの要求のOrigin・Refererで断る', () => {
    const base = { host: '127.0.0.1:8730', 'sec-fetch-site': 'same-origin' };
    expect(check({ ...base, origin: 'https://tv.example.com' })).toEqual(refused('tv.example.com'));
    expect(check({ ...base, referer: 'https://tv.example.com/guide' })).toEqual(
      refused('tv.example.com'),
    );
    expect(check({ ...base, origin: 'http://127.0.0.1:8730' })).toEqual({ ok: true });
    expect(check({ ...base, origin: 'http://[fd00::1]:8730' })).toEqual({ ok: true });
    // 別のサイトのリンクから開いたときのRefererでは断らない
    expect(
      check({ ...base, 'sec-fetch-site': 'cross-site', referer: 'https://example.com/' }),
    ).toEqual({ ok: true });
  });

  it('Tailscale Funnel（インターネットへの公開）は、ts.netの名前でも断る', () => {
    const name = 'vm.tailnet-0000.ts.net';
    expect(check({ host: name, 'tailscale-funnel-request': '?1' })).toEqual(refused(name));
  });
});
