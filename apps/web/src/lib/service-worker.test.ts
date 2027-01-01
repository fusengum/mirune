import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { SERVICE_WORKER_SOURCE } from './service-worker';

/*
 * Service Workerのソースをvmで動かし、何をキャッシュして何を素通りさせるかを確かめる。
 * キャッシュとfetchは偽物（Map）で、要求はmethod・url・mode・headersだけを持つ簡易なもの。
 */

const ORIGIN = 'https://mirune.example';

interface FakeRequest {
  method: string;
  url: string;
  mode: string;
  headers: { has: (name: string) => boolean };
}

const request = (
  path: string,
  over: { method?: string; mode?: string; range?: boolean; origin?: string } = {},
): FakeRequest => ({
  method: over.method ?? 'GET',
  url: `${over.origin ?? ORIGIN}${path}`,
  mode: over.mode ?? 'cors',
  headers: { has: (name) => over.range === true && name.toLowerCase() === 'range' },
});

class FakeCache {
  readonly entries = new Map<string, Response>();
  match(req: { url: string }): Promise<Response | undefined> {
    return Promise.resolve(this.entries.get(req.url)?.clone());
  }
  put(req: { url: string }, res: Response): Promise<void> {
    this.entries.delete(req.url);
    this.entries.set(req.url, res);
    return Promise.resolve();
  }
  keys(): Promise<{ url: string }[]> {
    return Promise.resolve([...this.entries.keys()].map((url) => ({ url })));
  }
  delete(req: { url: string }): Promise<boolean> {
    return Promise.resolve(this.entries.delete(req.url));
  }
}

interface FetchEvent {
  request: FakeRequest;
  responded: Promise<Response> | null;
  respondWith: (value: Promise<Response>) => void;
}

function load(network: (req: FakeRequest) => Promise<Response>) {
  const caches = new Map<string, FakeCache>();
  const listeners = new Map<string, (event: never) => void>();
  const fetched: string[] = [];
  const sandbox = {
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type: string, listener: (event: never) => void) => {
        listeners.set(type, listener);
      },
      skipWaiting: () => undefined,
      clients: { claim: () => Promise.resolve() },
    },
    caches: {
      open: (name: string) => {
        const existing = caches.get(name) ?? new FakeCache();
        caches.set(name, existing);
        return Promise.resolve(existing);
      },
      keys: () => Promise.resolve([...caches.keys()]),
      delete: (name: string) => Promise.resolve(caches.delete(name)),
    },
    fetch: (req: FakeRequest) => {
      fetched.push(req.url);
      return network(req);
    },
    Response,
    URL,
    Promise,
  };
  vm.runInNewContext(SERVICE_WORKER_SOURCE, sandbox);

  /** fetchの通知を送り、SWが応答を引き受けたか（respondWithを呼んだか）と、その応答を返す */
  function dispatch(req: FakeRequest): Promise<Response | null> {
    const event: FetchEvent = {
      request: req,
      responded: null,
      respondWith(value) {
        this.responded = value;
      },
    };
    listeners.get('fetch')?.(event as never);
    return Promise.resolve(event.responded);
  }
  return { dispatch, caches, fetched, listeners };
}

const html = (body: string, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

describe('Service Worker', () => {
  it('API・映像の断片・ダウンロード・範囲指定・POST・他のサイトは素通り', async () => {
    const sw = load(() => Promise.resolve(html('x')));
    for (const req of [
      request('/api/playback/hls/abc/seg_00001.m4s'),
      request('/api/playback/sessions', { method: 'POST' }),
      request('/api/downloads/1'),
      request('/api/thumbnails/1'),
      request('/api/thumbnails/1', { range: true }),
      request('/_next/static/media/a.woff2', { origin: 'https://other.example' }),
      request('/programs?_rsc=abc'),
      request('/watch/1', { mode: 'cors' }),
    ]) {
      expect(await sw.dispatch(req), req.url).toBeNull();
    }
    expect(sw.fetched).toEqual([]);
    expect(sw.caches.size).toBe(0);
  });

  it('/_next/static/ は、先にキャッシュを見て、なければ取ってキャッシュに入れる', async () => {
    const sw = load(() => Promise.resolve(new Response('js', { status: 200 })));
    const req = request('/_next/static/chunks/a.js', { mode: 'no-cors' });
    expect(await (await sw.dispatch(req))?.text()).toBe('js');
    expect(await (await sw.dispatch(req))?.text()).toBe('js');
    expect(sw.fetched).toHaveLength(1);
    expect(sw.caches.get('mirune-static-v1')?.entries.size).toBe(1);
  });

  it('/_next/static/ の失敗した応答はキャッシュしない', async () => {
    const sw = load(() => Promise.resolve(new Response('no', { status: 404 })));
    const req = request('/_next/static/chunks/missing.js');
    const response = await sw.dispatch(req);
    expect(response?.status).toBe(404);
    expect(sw.caches.get('mirune-static-v1')?.entries.size ?? 0).toBe(0);
  });

  it('番組表の画面は、つながるときはサーバーから取って控え、つながらないときに前回のものを出す', async () => {
    let online = true;
    const sw = load((req) =>
      online
        ? Promise.resolve(html(`<p>${req.url}</p>`))
        : Promise.reject(new TypeError('offline')),
    );
    const today = request('/guide?day=2026-11-08', { mode: 'navigate' });
    expect(await (await sw.dispatch(today))?.text()).toContain('day=2026-11-08');
    expect(sw.fetched).toHaveLength(1);

    online = false;
    // 同じ日はそのまま、控えていない日は最後に取った番組表
    expect(await (await sw.dispatch(today))?.text()).toContain('day=2026-11-08');
    const other = request('/guide?day=2026-11-01', { mode: 'navigate' });
    expect(await (await sw.dispatch(other))?.text()).toContain('day=2026-11-08');
  });

  it('ホーム（/）は、つながるときはサーバーの応答をそのまま返して控えない', async () => {
    const sw = load((req) => Promise.resolve(html(`<p>${req.url}</p>`)));
    await sw.dispatch(request('/guide?day=2026-11-08', { mode: 'navigate' }));
    const home = await sw.dispatch(request('/', { mode: 'navigate' }));
    expect(await home?.text()).toContain(`${ORIGIN}/`);
    expect([...(sw.caches.get('mirune-pages-v1')?.entries.keys() ?? [])]).toEqual([
      `${ORIGIN}/guide?day=2026-11-08`,
    ]);
  });

  it('ホーム画面のアイコンから開く / も、つながらないときは前回の番組表を出す', async () => {
    let online = true;
    const sw = load((req) =>
      online
        ? Promise.resolve(html(`<p>${req.url}</p>`))
        : Promise.reject(new TypeError('offline')),
    );
    await sw.dispatch(request('/guide?day=2026-11-08', { mode: 'navigate' }));
    // つながるあいだにホームを開いても、控えるのは番組表のみ（あとで番組表の代わりにホームが出ないように）
    await sw.dispatch(request('/', { mode: 'navigate' }));
    online = false;
    const home = await sw.dispatch(request('/', { mode: 'navigate' }));
    expect(home?.status).toBe(200);
    expect(await home?.text()).toContain('day=2026-11-08');
    const guide = await sw.dispatch(request('/guide', { mode: 'navigate' }));
    expect(await guide?.text()).toContain('day=2026-11-08');
  });

  it('ホームでサーバーが不調（5xx）なら控えた番組表、番組表の控えがなければ案内の画面', async () => {
    let status = 200;
    const sw = load((req) =>
      status === 200
        ? Promise.resolve(html(`<p>${req.url}</p>`))
        : Promise.resolve(new Response('down', { status })),
    );
    status = 503;
    const first = await sw.dispatch(request('/', { mode: 'navigate' }));
    expect(first?.status).toBe(503);
    expect(await first?.text()).toBe('down');
    status = 200;
    await sw.dispatch(request('/guide', { mode: 'navigate' }));
    status = 502;
    const fallback = await sw.dispatch(request('/', { mode: 'navigate' }));
    expect(await fallback?.text()).toContain('/guide');
  });

  it('番組表の控えは新しい8件まで', async () => {
    const sw = load((req) => Promise.resolve(html(req.url)));
    for (let day = 1; day <= 10; day += 1) {
      await sw.dispatch(
        request(`/guide?day=2026-11-${String(day).padStart(2, '0')}`, { mode: 'navigate' }),
      );
    }
    const cached = sw.caches.get('mirune-pages-v1');
    expect(cached?.entries.size).toBe(8);
    expect(cached?.entries.has(`${ORIGIN}/guide?day=2026-11-01`)).toBe(false);
    expect(cached?.entries.has(`${ORIGIN}/guide?day=2026-11-10`)).toBe(true);
  });

  it('番組表でも、エラーの応答・ログイン前の案内（401）は控えない。サーバーの不調（5xx）は控えがあれば控えを出す', async () => {
    let status = 200;
    const sw = load(() => Promise.resolve(html('guide', status)));
    const req = request('/guide', { mode: 'navigate' });
    await sw.dispatch(req);
    status = 401;
    expect((await sw.dispatch(req).then((r) => r?.status)) ?? 0).toBe(401);
    status = 503;
    const fallback = await sw.dispatch(req);
    expect(fallback?.status).toBe(200);
    expect(await fallback?.text()).toBe('guide');

    const fresh = load(() => Promise.resolve(html('down', 401)));
    await fresh.dispatch(req);
    expect(fresh.caches.get('mirune-pages-v1')?.entries.size ?? 0).toBe(0);
  });

  it('番組表がまだ控えられていないときにつながらなければ、案内の画面を出す。ほかの画面もキャッシュせず案内を出す', async () => {
    const sw = load(() => Promise.reject(new TypeError('offline')));
    const guide = await sw.dispatch(request('/guide', { mode: 'navigate' }));
    expect(guide?.status).toBe(503);
    const text = (await guide?.text()) ?? '';
    expect(text).toContain('接続できません');
    expect(text).toContain('同じネットワークに接続しているか');

    const page = await sw.dispatch(request('/programs', { mode: 'navigate' }));
    expect(page?.status).toBe(503);
    expect(sw.caches.get('mirune-pages-v1')?.entries.size ?? 0).toBe(0);
  });

  it('番組表以外の画面は、つながるときはそのままサーバーの応答を返し、キャッシュしない', async () => {
    const sw = load(() => Promise.resolve(html('programs')));
    const response = await sw.dispatch(request('/programs', { mode: 'navigate' }));
    expect(await response?.text()).toBe('programs');
    expect(sw.caches.size).toBe(0);
  });

  it('有効化で、古いバージョンのmirune- のキャッシュだけを削除する', async () => {
    const sw = load(() => Promise.resolve(html('x')));
    sw.caches.set('mirune-static-v0', new FakeCache());
    sw.caches.set('other-app', new FakeCache());
    await sw.dispatch(request('/_next/static/a.js'));
    const waits: Promise<unknown>[] = [];
    sw.listeners.get('activate')?.({
      waitUntil: (value: Promise<unknown>) => {
        waits.push(value);
      },
    } as never);
    await Promise.all(waits);
    expect([...sw.caches.keys()].sort()).toEqual(['mirune-static-v1', 'other-app']);
  });
});
