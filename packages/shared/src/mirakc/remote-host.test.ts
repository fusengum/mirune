import { describe, expect, it } from 'vitest';
import {
  RemoteHostError,
  probeStreamDecode,
  judgeUpstreamDecode,
  probeRemoteHost,
  remoteHostNotices,
  remoteSoftwareLabel,
  summarizeRemoteTuners,
} from './remote-host';

describe('summarizeRemoteTuners', () => {
  it('使えないもの、故障、扱えない種類を分け、使用中を記録する', () => {
    const summary = summarizeRemoteTuners([
      { index: 2, name: 'MLT', types: ['GR', 'BS', 'CS'], users: [] },
      { index: 0, name: 'PT3-S1', types: ['BS', 'CS'], isAvailable: false },
      { index: 1, name: 'PT3-T1', types: ['GR'], users: [{ id: 'edcb', priority: 0 }] },
      { index: 3, name: 'SKY', types: ['SKY'] },
      { index: 4, name: 'BROKEN', types: ['GR'], isFault: true },
    ]);
    expect(summary.usable).toEqual([
      { index: 1, name: 'PT3-T1', types: ['GR'], band: 'gr' },
      { index: 2, name: 'MLT', types: ['GR', 'BS', 'CS'], band: 'any' },
    ]);
    expect(summary.skipped).toEqual([
      { index: 0, name: 'PT3-S1', reason: 'disabled' },
      { index: 3, name: 'SKY', reason: 'unsupported_types' },
      { index: 4, name: 'BROKEN', reason: 'fault' },
    ]);
    expect(summary.busy).toEqual([
      { index: 1, name: 'PT3-T1', users: [{ id: 'edcb', priority: 0 }] },
    ]);
  });

  it('同じ名前が重なればindexを添える（Mirakurunは重複を許す）', () => {
    const summary = summarizeRemoteTuners([
      { index: 0, name: 'PX', types: ['GR'] },
      { index: 1, name: 'PX', types: ['GR'] },
    ]);
    expect(summary.usable.map((t) => t.name)).toEqual(['PX (0)', 'PX (1)']);
  });
});

describe('judgeUpstreamDecode', () => {
  it('Mirakurun：有効なチューナーにdecoderがあればupstream、なければserver', () => {
    expect(
      judgeUpstreamDecode({
        mirakurunTuners: [
          { name: 'a', decoder: 'arib-b25-stream-test' },
          { name: 'b', isDisabled: true },
        ],
      }),
    ).toBe('upstream');
    expect(judgeUpstreamDecode({ mirakurunTuners: [{ name: 'a' }, { name: 'b' }] })).toBe('server');
    expect(judgeUpstreamDecode({ mirakurunTuners: [{ name: 'a', isDisabled: true }] })).toBe(
      'unknown',
    );
    expect(judgeUpstreamDecode({ mirakurunTuners: 'x' })).toBe('unknown');
  });

  it('mirakc：decode-filterかdecoded: trueのチューナーがあればupstream', () => {
    expect(
      judgeUpstreamDecode({
        mirakcConfig: { filters: { 'decode-filter': { command: 'arib-b25-stream-test -v 0' } } },
      }),
    ).toBe('upstream');
    expect(judgeUpstreamDecode({ mirakcConfig: { tuners: [{ name: 't', decoded: true }] } })).toBe(
      'upstream',
    );
    expect(judgeUpstreamDecode({ mirakcConfig: { tuners: [{ name: 't' }] } })).toBe('server');
    expect(judgeUpstreamDecode({})).toBe('unknown');
  });
});

type Routes = Record<string, { status: number; body?: unknown }>;

function fakeFetch(routes: Routes): typeof fetch {
  return (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    const route = routes[path];
    if (route === undefined) return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(
      new Response(route.body === undefined ? null : JSON.stringify(route.body), {
        status: route.status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
}

describe('probeRemoteHost', () => {
  const tuners = [
    { index: 0, name: 'T1', types: ['GR'], users: [] },
    { index: 1, name: 'S1', types: ['BS', 'CS'], users: [{ id: 'epg', priority: -1 }] },
  ];

  it('Mirakurun：/api/config/tuners が読めて、decoderから復号の場所が分かる', async () => {
    const probe = await probeRemoteHost('http://192.0.2.10:40772', {
      fetch: fakeFetch({
        '/api/version': { status: 200, body: { current: '4.3.0', latest: '4.3.0' } },
        '/api/tuners': { status: 200, body: tuners },
        '/api/config/tuners': {
          status: 200,
          body: [{ name: 'T1', types: ['GR'], command: 'recpt1', decoder: 'arib-b25-stream-test' }],
        },
      }),
    });
    expect(probe.software).toBe('mirakurun');
    expect(probe.version).toBe('4.3.0');
    expect(probe.decode).toBe('upstream');
    expect(probe.tuners.usable).toHaveLength(2);
    expect(probe.tuners.busy).toEqual([
      { index: 1, name: 'S1', users: [{ id: 'epg', priority: -1 }] },
    ]);
    expect(remoteSoftwareLabel(probe)).toBe('Mirakurun 4.3.0');
  });

  it('mirakc：/api/config が読めて、decode-filterがなければserver', async () => {
    const probe = await probeRemoteHost('http://192.0.2.10:40772/', {
      fetch: fakeFetch({
        '/api/version': { status: 200, body: { current: '3.4.92', latest: '3.4.92' } },
        '/api/tuners': { status: 200, body: tuners },
        '/api/config': { status: 200, body: { tuners: [{ name: 'T1' }] } },
      }),
    });
    expect(probe.software).toBe('mirakc');
    expect(probe.decode).toBe('server');
    expect(remoteSoftwareLabel(probe)).toBe('Mirakurun互換のソフト（バージョン3.4.92）');
  });

  it('設定が読めなくても /api/tuners があれば成功し、ソフトと復号はunknownになる', async () => {
    const probe = await probeRemoteHost('http://192.0.2.10:40772', {
      fetch: fakeFetch({ '/api/tuners': { status: 200, body: tuners } }),
    });
    expect(probe).toMatchObject({ software: 'unknown', version: null, decode: 'unknown' });
    expect(remoteSoftwareLabel(probe)).toBe('Mirakurunまたは互換のソフト');
  });

  it('/api/tuners が読めなければ失敗（接続できない、形が違う）', async () => {
    await expect(
      probeRemoteHost('http://192.0.2.10:40772', {
        fetch: fakeFetch({ '/api/tuners': { status: 503 } }),
      }),
    ).rejects.toThrow(RemoteHostError);
    await expect(
      probeRemoteHost('http://192.0.2.10:40772', {
        fetch: fakeFetch({ '/api/tuners': { status: 200, body: { not: 'a list' } } }),
      }),
    ).rejects.toThrow('形が違う');
    await expect(
      probeRemoteHost('http://192.0.2.10:40772', {
        fetch: () => Promise.reject(new TypeError('fetch failed')),
      }),
    ).rejects.toThrow('接続できなかった');
  });
});

describe('remoteHostNotices', () => {
  const probe = (over: Partial<Parameters<typeof remoteHostNotices>[0]['probe']> = {}) => ({
    tuners: {
      usable: [
        { index: 0, name: 'T1', types: ['GR'], band: 'gr' as const },
        { index: 1, name: 'T2', types: ['GR'], band: 'gr' as const },
      ],
      skipped: [],
      busy: [],
    },
    decode: 'unknown' as const,
    ...over,
  });

  it('使える本数より多く登録しようとしたらエラー', () => {
    const notices = remoteHostNotices({ probe: probe(), forMirune: 3, pattern: 2 });
    expect(notices.map((n) => n.kind)).toEqual(['more_than_detected']);
    expect(notices[0]?.level).toBe('error');
    expect(notices[0]?.message).toContain('2本');
  });

  it('すべてをMiruneが使うときは取り合いの注意、ほかの利用者がいればその注意', () => {
    expect(
      remoteHostNotices({ probe: probe(), forMirune: 2, pattern: 2 }).map((n) => n.kind),
    ).toEqual(['all_tuners']);
    const busy = probe({
      tuners: {
        usable: probe().tuners.usable,
        skipped: [],
        busy: [{ index: 0, name: 'T1', users: [{ id: 'edcb', priority: 0 }] }],
      },
    });
    const notices = remoteHostNotices({ probe: busy, forMirune: 1, pattern: 2 });
    expect(notices.map((n) => n.kind)).toEqual(['others_using']);
    expect(notices[0]?.message).toContain('T1');
  });

  it('復号の場所：パターン4で相手に復号器がなければエラー、それ以外で相手が復号しなければ警告', () => {
    expect(
      remoteHostNotices({ probe: probe({ decode: 'server' }), forMirune: 1, pattern: 4 }).map(
        (n) => [n.kind, n.level],
      ),
    ).toEqual([['pattern4_without_decoder', 'error']]);
    expect(
      remoteHostNotices({ probe: probe({ decode: 'server' }), forMirune: 1, pattern: 6 }).map(
        (n) => [n.kind, n.level],
      ),
    ).toEqual([['server_decode', 'warning']]);
    expect(
      remoteHostNotices({ probe: probe({ decode: 'upstream' }), forMirune: 1, pattern: 6 }),
    ).toEqual([]);
    expect(
      remoteHostNotices({ probe: probe({ decode: 'server' }), forMirune: 0, pattern: 6 }),
    ).toEqual([]);
    expect(
      remoteHostNotices({ probe: probe({ decode: 'upstream' }), forMirune: 1, pattern: 4 }),
    ).toEqual([]);
    expect(
      remoteHostNotices({ probe: probe({ decode: 'unknown' }), forMirune: 1, pattern: 4 }),
    ).toEqual([]);
  });

  it('文はですます調で、内部用語を出さない', () => {
    const all = [
      ...remoteHostNotices({ probe: probe({ decode: 'server' }), forMirune: 3, pattern: 4 }),
      ...remoteHostNotices({ probe: probe({ decode: 'upstream' }), forMirune: 2, pattern: 2 }),
    ];
    for (const n of all) {
      expect(n.message).toMatch(/。$/);
      expect(n.message).not.toMatch(/ring|TS\b|HEVC|mirakc|EPG|ストリーム|recorder/);
    }
  });
});

/** 188バイトのTSのパケットを並べる。scrambledなら暗号のままの印（transport_scrambling_control = 10）を付ける */
function tsPackets(count: number, scrambled: boolean, pid = 0x0100): Uint8Array {
  const data = new Uint8Array(188 * count);
  for (let i = 0; i < count; i += 1) {
    const o = i * 188;
    data[o] = 0x47;
    data[o + 1] = (pid >> 8) & 0x1f;
    data[o + 2] = pid & 0xff;
    data[o + 3] = (scrambled ? 0x80 : 0x00) | 0x10;
  }
  return data;
}

function streamFetch(routes: Record<string, () => Response>): typeof fetch {
  const fake: typeof fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const route = routes[`${url.pathname}${url.search}`];
    return Promise.resolve(
      route === undefined ? new Response('not found', { status: 404 }) : route(),
    );
  };
  return fake;
}

describe('probeStreamDecode', () => {
  const channels = () =>
    Response.json([
      { type: 'CS', channel: 'CS2' },
      { type: 'BS', channel: 'BS15_0' },
      { type: 'GR', channel: '27' },
    ]);

  it('無料の放送（地デジが先）を受け、暗号がなければマシン側で復号できる', async () => {
    const result = await probeStreamDecode('http://192.0.2.20:40772', {
      fetch: streamFetch({
        '/api/channels': channels,
        '/api/channels/GR/27/stream?decode=1': () => new Response(tsPackets(9_000, false)),
      }),
    });
    expect(result).toEqual({ result: 'upstream', channel: 'GR 27' });
  });

  it('暗号のままならマシン側では復号しない。CSは使わない', async () => {
    const result = await probeStreamDecode('http://192.0.2.20:40772', {
      fetch: streamFetch({
        '/api/channels': channels,
        '/api/channels/GR/27/stream?decode=1': () => new Response('busy', { status: 503 }),
        '/api/channels/BS/BS15_0/stream?decode=1': () => new Response(tsPackets(9_000, true)),
        '/api/channels/CS/CS2/stream?decode=1': () => new Response(tsPackets(9_000, false)),
      }),
    });
    expect(result).toEqual({ result: 'server', channel: 'BS BS15_0' });
  });

  it('ふさがっている・少なすぎるときは判定しない', async () => {
    const result = await probeStreamDecode('http://192.0.2.20:40772', {
      fetch: streamFetch({
        '/api/channels': channels,
        '/api/channels/GR/27/stream?decode=1': () => new Response('busy', { status: 503 }),
        '/api/channels/BS/BS15_0/stream?decode=1': () => new Response(tsPackets(100, false)),
      }),
    });
    expect(result).toEqual({ result: 'unknown', channel: null });
  });

  it('全録で使っている電波を先に試す（チューナーを分け合って受けられる）。有料のCSは先にしない', async () => {
    const asked: string[] = [];
    const routes: Record<string, () => Response> = {
      '/api/channels': channels,
      '/api/channels/GR/27/stream?decode=1': () => new Response('busy', { status: 503 }),
      '/api/channels/BS/BS15_0/stream?decode=1': () => new Response(tsPackets(9_000, false)),
      '/api/channels/CS/CS2/stream?decode=1': () => new Response(tsPackets(9_000, false)),
    };
    const base = streamFetch(routes);
    const result = await probeStreamDecode('http://192.0.2.20:40772', {
      fetch: (input, init) => {
        asked.push(new URL(input instanceof Request ? input.url : input).pathname);
        return base(input, init);
      },
      maxChannels: 1,
      preferChannels: [
        { type: 'CS', channel: 'CS2' },
        { type: 'BS', channel: 'BS15_0' },
      ],
    });
    expect(result).toEqual({ result: 'upstream', channel: 'BS BS15_0' });
    expect(asked).toEqual(['/api/channels', '/api/channels/BS/BS15_0/stream']);
  });
});
