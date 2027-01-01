import { describe, expect, it } from 'vitest';
import { TimeshiftLocationError, createMirakcAClient, shardEndpoints } from './timeshift-client';

const BASE = 'http://mirakc-a:40772';

const service = (id: number) => ({
  id,
  serviceId: id % 100000,
  networkId: Math.floor(id / 100000),
});
const recorder = (name: string, id: number) => ({
  name,
  service: service(id),
  startTime: null,
  endTime: null,
  duration: 0,
  numRecords: 0,
  recording: true,
  currentRecordId: null,
});

/** チューナー別のmirakc（ポート）ごとの録画器。届いた要求を残す */
function fakeMirakc(shards: Record<string, { recorders: [string, number][]; down?: boolean }>) {
  const requests: string[] = [];
  const fetch = (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    requests.push(`${url.port}${url.pathname}`);
    const shard = shards[url.port];
    if (shard === undefined || shard.down === true)
      return Promise.reject(new Error('ECONNREFUSED'));
    const json = (body: unknown) =>
      Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    if (url.pathname === '/api/version') return json({ current: '3.4.92', latest: '3.4.92' });
    if (url.pathname === '/api/timeshift') {
      return json(shard.recorders.map(([name, id]) => recorder(name, id)));
    }
    if (url.pathname === '/api/services') return json(shard.recorders.map(([, id]) => service(id)));
    const one = /^\/api\/timeshift\/([^/]+)$/.exec(url.pathname);
    if (one !== null) {
      const found = shard.recorders.find(([name]) => name === one[1]);
      return found === undefined
        ? Promise.resolve(new Response('not found', { status: 404 }))
        : json(recorder(found[0], found[1]));
    }
    if (/^\/api\/services\/\d+\/programs$/.test(url.pathname)) return json([]);
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  return { fetch, requests };
}

const layoutOf = (text: string | null) => () => Promise.resolve(text);

describe('shardEndpoints', () => {
  it('layout.tsv がなければ今のURL、あればチューナー別のmirakcのポートのURL', () => {
    expect(shardEndpoints(BASE, null)).toEqual([BASE]);
    expect(shardEndpoints(BASE, 't1\t40780\nt3\t40781\n')).toEqual([
      'http://mirakc-a:40780',
      'http://mirakc-a:40781',
    ]);
    // チューナー別のmirakcが0（全録する局がない）、壊れた行は飛ばす
    expect(shardEndpoints(BASE, '')).toEqual([]);
    expect(shardEndpoints(BASE, 't1\tx\n\nt2\t40782\n')).toEqual(['http://mirakc-a:40782']);
  });
});

describe('createMirakcAClient（全録のチューナー別のmirakcを読む。docs/design/timeshift-hot-change.md §4.8）', () => {
  it('1プロセスの形（layout.tsv がない）では MIRAKC_A_URL だけを読む', async () => {
    const mirakc = fakeMirakc({ '40772': { recorders: [['ch_1', 3273801040]] } });
    const client = createMirakcAClient({
      baseUrl: BASE,
      stateDir: '/var/lib/mirune/mirakc-a',
      readText: layoutOf(null),
      fetch: mirakc.fetch,
    });
    expect(await client.endpoints()).toEqual([BASE]);
    expect(await client.baseUrlFor('ch_1')).toBe(BASE);
    expect((await client.getTimeshiftRecorder('ch_1')).name).toBe('ch_1');
    expect((await client.getTimeshiftRecorders()).map((r) => r.name)).toEqual(['ch_1']);
    expect(client.recordStreamUrl('ch_1', 5).toString()).toBe(
      `${BASE}/api/timeshift/ch_1/records/5/stream`,
    );
    // 置き場を問い合わせない（1つしかない）
    expect(mirakc.requests).toEqual(['40772/api/timeshift/ch_1', '40772/api/timeshift']);
  });

  it('状態ディレクトリを渡さなければ、layout.tsv を読まない', async () => {
    let read = 0;
    const client = createMirakcAClient({
      baseUrl: BASE,
      readText: () => {
        read += 1;
        return Promise.resolve('t1\t40780\n');
      },
      fetch: fakeMirakc({}).fetch,
    });
    expect(await client.endpoints()).toEqual([BASE]);
    expect(read).toBe(0);
  });

  it('チューナー別のmirakcの形では、録画器のあるチューナー別のmirakcに送り、一覧はまとめる', async () => {
    const mirakc = fakeMirakc({
      '40780': { recorders: [['ch_1', 3273801040]] },
      '40781': {
        recorders: [
          ['ch_2', 400101],
          ['ch_3', 400103],
        ],
      },
    });
    const client = createMirakcAClient({
      baseUrl: BASE,
      stateDir: '/state',
      readText: layoutOf('t1\t40780\nt2\t40781\n'),
      fetch: mirakc.fetch,
    });
    expect(await client.baseUrlFor('ch_3')).toBe('http://mirakc-a:40781');
    expect((await client.getTimeshiftRecorder('ch_1')).name).toBe('ch_1');
    expect((await client.getTimeshiftRecorders()).map((r) => r.name).sort()).toEqual([
      'ch_1',
      'ch_2',
      'ch_3',
    ]);
    expect((await client.getServices()).map((s) => s.id).sort((a, b) => a - b)).toEqual([
      400101, 400103, 3273801040,
    ]);
    expect(await client.getServicePrograms(400103)).toEqual([]);
    expect(mirakc.requests).toContain('40781/api/services/400103/programs');
    // 再生・変換は、先に記録を読んでチューナー別のmirakcを覚えてから、URLを作る
    expect(client.recordStreamUrl('ch_2', 7).toString()).toBe(
      'http://mirakc-a:40781/api/timeshift/ch_2/records/7/stream',
    );
  });

  it('置き場は覚えておき、チューナー別のmirakcが増えたり録画器が移ったりしたら問い合わせ直す', async () => {
    let layout = 't1\t40780\nt2\t40781\n';
    let clock = 0;
    const shards = {
      '40780': { recorders: [['ch_1', 1]] as [string, number][] },
      '40781': { recorders: [['ch_2', 2]] as [string, number][] },
      '40782': { recorders: [] as [string, number][] },
    };
    const mirakc = fakeMirakc(shards);
    const client = createMirakcAClient({
      baseUrl: BASE,
      stateDir: '/state',
      readText: () => Promise.resolve(layout),
      fetch: mirakc.fetch,
      now: () => clock,
      layoutCacheMs: 1_000,
      locationCacheMs: 10_000,
    });
    expect(await client.baseUrlFor('ch_1')).toBe('http://mirakc-a:40780');
    const asked = mirakc.requests.length;
    expect(await client.baseUrlFor('ch_1')).toBe('http://mirakc-a:40780');
    expect(mirakc.requests.length).toBe(asked);

    // ch_1 のチューナーを外し、t3（40782）へ移した
    layout = 't2\t40781\nt3\t40782\n';
    shards['40782'].recorders = [['ch_1', 1]];
    clock = 2_000;
    expect(await client.baseUrlFor('ch_1')).toBe('http://mirakc-a:40782');
  });

  it('止まっているチューナー別のmirakcの録画器は「置き場が分からない」で、記録がない（404）とは分ける', async () => {
    const mirakc = fakeMirakc({
      '40780': { recorders: [['ch_1', 1]] },
      '40781': { recorders: [['ch_2', 2]], down: true },
    });
    const client = createMirakcAClient({
      baseUrl: BASE,
      stateDir: '/state',
      readText: layoutOf('t1\t40780\nt2\t40781\n'),
      fetch: mirakc.fetch,
    });
    // 動いているチューナー別のmirakcの録画器は読める
    expect(await client.baseUrlFor('ch_1')).toBe('http://mirakc-a:40780');
    await expect(client.baseUrlFor('ch_2')).rejects.toBeInstanceOf(TimeshiftLocationError);
    // まとめて読む一覧は、1つでも応えなければ例外（1プロセスの形で mirakc が応えないときと同じ）
    await expect(client.getTimeshiftRecorders()).rejects.toThrow();
    await expect(client.getVersion()).rejects.toThrow();
  });

  it('チューナー別のmirakcが0（全録する局がない）なら、一覧は空で、版は例外', async () => {
    const client = createMirakcAClient({
      baseUrl: BASE,
      stateDir: '/state',
      readText: layoutOf(''),
      fetch: fakeMirakc({}).fetch,
    });
    expect(await client.getTimeshiftRecorders()).toEqual([]);
    await expect(client.getVersion()).rejects.toBeInstanceOf(TimeshiftLocationError);
  });
});
