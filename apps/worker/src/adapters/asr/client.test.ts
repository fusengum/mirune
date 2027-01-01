import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AsrError, YOMI_BATCH, createAsrClient } from './client';

/** asrの偽物。deploy/asr/server.pyの口と同じ形で答える */
type Handler = (req: IncomingMessage, body: Buffer, res: ServerResponse) => void;
const servers: Server[] = [];

async function fakeAsr(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      handler(req, Buffer.concat(chunks), res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => {
            resolve();
          });
        }),
    ),
  );
});

const readyHealth = {
  state: 'ready',
  device: 'cpu',
  model: 'tiny',
  computeType: 'int8',
  loaded: false,
  download: null,
};

describe('asrのクライアント', () => {
  it('healthzを読む（取得中の進みも）', async () => {
    const url = await fakeAsr((_req, _body, res) => {
      json(res, 200, {
        ...readyHealth,
        state: 'downloading',
        download: { doneBytes: 10, totalBytes: 100, bytesPerSec: 5 },
      });
    });
    const health = await createAsrClient({ baseUrl: url }).health();
    expect(health.state).toBe('downloading');
    expect(health.download?.totalBytes).toBe(100);
  });

  it('errorの種類とdetailを読む', async () => {
    const url = await fakeAsr((_req, _body, res) => {
      json(res, 200, { ...readyHealth, state: 'error', error: 'space', detail: 'no space' });
    });
    const health = await createAsrClient({ baseUrl: url }).health();
    expect(health.error).toBe('space');
    expect(health.detail).toBe('no space');
  });

  it('transcribeはPCMをそのまま送り、区間を返す', async () => {
    let received = 0;
    let contentType = '';
    const url = await fakeAsr((req, body, res) => {
      received = body.length;
      contentType = req.headers['content-type'] ?? '';
      json(res, 200, {
        segments: [{ startMs: 100, endMs: 900, text: 'こんにちは' }],
        elapsedMs: 7,
      });
    });
    const out = await createAsrClient({ baseUrl: `${url}/` }).transcribe(Buffer.alloc(64_000));
    expect(received).toBe(64_000);
    expect(contentType).toBe('application/octet-stream');
    expect(out.segments).toEqual([{ startMs: 100, endMs: 900, text: 'こんにちは' }]);
  });

  it.each([
    [409, { code: 'busy' }, 'busy'],
    [503, { code: 'not_ready' }, 'not_ready'],
    [503, { code: 'gpu_memory', message: 'out of memory' }, 'gpu_memory'],
    [500, { code: 'cuda_error', message: 'x' }, 'cuda_error'],
    [400, { code: 'bad_pcm' }, 'failed'],
    [413, { code: 'too_large' }, 'failed'],
  ])('%i %j は %s の種類にする', async (status, body, kind) => {
    const url = await fakeAsr((_req, _body, res) => {
      json(res, status, body);
    });
    const error = await createAsrClient({ baseUrl: url })
      .transcribe(Buffer.alloc(4))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AsrError);
    expect((error as AsrError).kind).toBe(kind);
    expect((error as AsrError).status).toBe(status);
  });

  it('応答の形が違えばbad_response', async () => {
    const url = await fakeAsr((_req, _body, res) => {
      json(res, 200, { segments: [{ startMs: 'a' }], elapsedMs: 1 });
    });
    const error = await createAsrClient({ baseUrl: url })
      .transcribe(Buffer.alloc(4))
      .catch((e: unknown) => e);
    expect((error as AsrError).kind).toBe('bad_response');
  });

  it('つながらなければunreachable', async () => {
    const url = await fakeAsr((_req, _body, res) => {
      json(res, 200, readyHealth);
    });
    await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
    const error = await createAsrClient({ baseUrl: url })
      .health()
      .catch((e: unknown) => e);
    expect((error as AsrError).kind).toBe('unreachable');
  });

  it('呼び出し側が取り消したときは、unreachableにしない', async () => {
    const url = await fakeAsr(() => {
      // 答えない
    });
    const controller = new AbortController();
    const pending = createAsrClient({ baseUrl: url })
      .transcribe(Buffer.alloc(4), controller.signal)
      .catch((e: unknown) => e);
    controller.abort();
    expect(await pending).not.toBeInstanceOf(AsrError);
  });

  it('yomiは同じ順で返し、多ければ分けて頼む', async () => {
    const sizes: number[] = [];
    const url = await fakeAsr((_req, body, res) => {
      const { texts } = JSON.parse(body.toString()) as { texts: string[] };
      sizes.push(texts.length);
      json(res, 200, { yomi: texts.map((t) => `y${t}`) });
    });
    const texts = Array.from({ length: YOMI_BATCH + 5 }, (_, i) => String(i));
    const out = await createAsrClient({ baseUrl: url }).yomi(texts);
    expect(sizes).toEqual([YOMI_BATCH, 5]);
    expect(out).toEqual(texts.map((t) => `y${t}`));
  });

  it('yomiの数が合わなければbad_response。空なら呼ばない', async () => {
    let calls = 0;
    const url = await fakeAsr((_req, _body, res) => {
      calls++;
      json(res, 200, { yomi: [] });
    });
    const client = createAsrClient({ baseUrl: url });
    expect(await client.yomi([])).toEqual([]);
    expect(calls).toBe(0);
    const error = await client.yomi(['a']).catch((e: unknown) => e);
    expect((error as AsrError).kind).toBe('bad_response');
  });

  it('unloadは409をbusyにする', async () => {
    const url = await fakeAsr((_req, _body, res) => {
      json(res, 409, { code: 'busy' });
    });
    const error = await createAsrClient({ baseUrl: url })
      .unload()
      .catch((e: unknown) => e);
    expect((error as AsrError).kind).toBe('busy');
  });

  it('healthのocrを読む。古いasrにはない', async () => {
    const url = await fakeAsr((_req, _body, res) => {
      json(res, 200, {
        ...readyHealth,
        ocr: { state: 'downloading', provider: 'cpu', loaded: false, download: null },
      });
    });
    expect((await createAsrClient({ baseUrl: url }).health()).ocr).toEqual({
      state: 'downloading',
      provider: 'cpu',
      loaded: false,
    });
  });

  it('ocrは本体をそのまま送り、前後を省くときは?prev=0・?next=0を付ける', async () => {
    const seen: { url: string; bytes: number }[] = [];
    const line = {
      t: '速報',
      s: 0.9,
      q: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      ap: { h: 1, tsd: null },
      mo: { m05: { ncc: 0.5, fring: null }, p05: null, m3: null, p3: null },
      gm: { m05: 0.1, p05: null, m3: null, p3: null },
    };
    const url = await fakeAsr((req, body, res) => {
      seen.push({ url: req.url ?? '', bytes: body.length });
      json(res, 200, { lines: [line], elapsedMs: 3 });
    });
    const client = createAsrClient({ baseUrl: url });
    const out = await client.ocr(Buffer.alloc(10), { prev: true, next: true });
    await client.ocr(Buffer.alloc(8), { prev: false, next: true });
    await client.ocr(Buffer.alloc(6), { prev: true, next: false });
    await client.ocr(Buffer.alloc(4), { prev: false, next: false });
    expect(out.lines[0]?.t).toBe('速報');
    expect(seen).toEqual([
      { url: '/v1/ocr', bytes: 10 },
      { url: '/v1/ocr?prev=0', bytes: 8 },
      { url: '/v1/ocr?next=0', bytes: 6 },
      { url: '/v1/ocr?prev=0&next=0', bytes: 4 },
    ]);
  });

  it('ocrの400 bad_sizeはfailed、応答の形が違えばbad_response', async () => {
    const url = await fakeAsr((_req, body, res) => {
      if (body.length === 1) json(res, 400, { code: 'bad_size' });
      else json(res, 200, { lines: [{ t: 1 }], elapsedMs: 1 });
    });
    const client = createAsrClient({ baseUrl: url });
    const a = await client
      .ocr(Buffer.alloc(1), { prev: true, next: true })
      .catch((e: unknown) => e);
    expect((a as AsrError).kind).toBe('failed');
    const b = await client
      .ocr(Buffer.alloc(2), { prev: true, next: true })
      .catch((e: unknown) => e);
    expect((b as AsrError).kind).toBe('bad_response');
  });

  it('judgeTelopsはJSONを送り、行とmetricsを返す。unloadはtargetを付ける', async () => {
    const seen: { url: string; body: string }[] = [];
    const url = await fakeAsr((req, body, res) => {
      seen.push({ url: req.url ?? '', body: body.toString() });
      if (req.url?.startsWith('/v1/unload') === true) json(res, 200, { unloaded: true });
      else json(res, 200, { lines: [[1500, 'テロップ']], metrics: { frames: 2 } });
    });
    const client = createAsrClient({ baseUrl: url });
    const out = await client.judgeTelops({ frames: 2, lines: [], cm: [[0, 1000]] });
    await client.unload(undefined, 'ocr');
    await client.unload();
    expect(out).toEqual({ lines: [[1500, 'テロップ']], metrics: { frames: 2 } });
    expect(seen.map((s) => s.url)).toEqual([
      '/v1/telop/judge',
      '/v1/unload?target=ocr',
      '/v1/unload?target=asr',
    ]);
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({ frames: 2, lines: [], cm: [[0, 1000]] });
  });

  it('fetchModelは/v1/fetchにPOSTする', async () => {
    let seen = '';
    const url = await fakeAsr((req, _body, res) => {
      seen = `${req.method ?? ''} ${req.url ?? ''}`;
      json(res, 202, { accepted: true });
    });
    await createAsrClient({ baseUrl: url }).fetchModel();
    expect(seen).toBe('POST /v1/fetch');
  });
});
