import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { logoLine } from '../testing/logo-fixture';
import { type CollectedLogo, collectLogos, parseLogoLine } from './collect-logos';

const fakeArib = fileURLToPath(new URL('../testing/fake-bin/mirakc-arib', import.meta.url));

describe('parseLogoLine', () => {
  it('collect-logosの1行を読む（種類・ID・版・網・PNG）', () => {
    const logo = parseLogoLine(logoLine({ nid: 32738, id: 17, type: 5, version: 9 }));
    expect(logo).toMatchObject({ networkId: 32738, logoId: 17, type: 5, version: 9 });
    expect(logo?.png.subarray(1, 4).toString('latin1')).toBe('PNG');
  });

  it('NHKのロゴID 0は「なし」ではなく、そのまま読む', () => {
    expect(parseLogoLine(logoLine({ nid: 32736, id: 0, type: 3 }))?.logoId).toBe(0);
  });

  it('BSの行（services付き）も読む。servicesは使わない', () => {
    const line = JSON.parse(logoLine({ nid: 4, id: 4, type: 3 })) as Record<string, unknown>;
    line.services = [{ nid: 4, tsid: 16625, sid: 101 }];
    expect(parseLogoLine(JSON.stringify(line))).toMatchObject({ networkId: 4, logoId: 4 });
  });

  it.each([
    ['空行', ''],
    ['JSONでない', 'not json'],
    ['項目が足りない', '{"type":5,"id":1}'],
    ['種類が範囲外', logoLine({ nid: 1, id: 1, type: 6 })],
    [
      'dataがPNGのdata URLでない',
      JSON.stringify({ type: 5, id: 1, version: 1, data: 'data:image/gif;base64,AAAA', nid: 1 }),
    ],
    [
      '中身がPNGでない',
      JSON.stringify({
        type: 5,
        id: 1,
        version: 1,
        data: `data:image/png;base64,${Buffer.from('hello').toString('base64')}`,
        nid: 1,
      }),
    ],
  ])('読み捨てる：%s', (_name, line) => {
    expect(parseLogoLine(line)).toBeNull();
  });
});

describe('collectLogos（偽のmirakc-arib）', () => {
  let dir: string;
  const saved = process.env.FAKE_LOGO_LINES_FILE;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirune-logos-'));
    const lines = [
      logoLine({ nid: 32738, id: 17, type: 5, version: 9 }),
      logoLine({ nid: 32738, id: 17, type: 3, version: 9 }),
      'ロゴではない行',
      logoLine({ nid: 32738, id: 17, type: 5, version: 9 }),
    ];
    await writeFile(join(dir, 'lines.jsonl'), `${lines.join('\n')}\n`);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    process.env.FAKE_LOGO_LINES_FILE = join(dir, 'lines.jsonl');
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.FAKE_LOGO_LINES_FILE;
    else process.env.FAKE_LOGO_LINES_FILE = saved;
  });

  it('入力（録画の切り出し）が終わったら、読めたロゴをすべて渡してeofで終わる', async () => {
    const got: CollectedLogo[] = [];
    const result = await collectLogos({
      command: fakeArib,
      input: Readable.from([Buffer.alloc(188)]),
      timeoutMs: 10_000,
      onLogo: (logo) => {
        got.push(logo);
        return false;
      },
    });
    expect(result).toMatchObject({ end: 'eof', received: 3, skipped: 1, exitCode: 0 });
    expect(got.map((l) => [l.logoId, l.type])).toEqual([
      [17, 5],
      [17, 3],
      [17, 5],
    ]);
  });

  it('終わらない入力（ライブの受信）は、onLogoがtrueを返したところで止める', async () => {
    const input = new PassThrough();
    const result = await collectLogos({
      command: fakeArib,
      input,
      timeoutMs: 10_000,
      onLogo: (logo) => logo.type === 3,
    });
    expect(result).toMatchObject({ end: 'done', received: 2 });
    // 止めたあとは、入力（受信）も閉じている
    expect(input.destroyed).toBe(true);
  });

  // 偽のmirakc-aribの起動が混んだCIでは数百ミリ秒かかり、短い時間切れではロゴを出す前に止まる
  it('時間切れで止める（入力は終わらない）', { timeout: 20_000 }, async () => {
    const input = new PassThrough();
    const started = Date.now();
    const result = await collectLogos({
      command: fakeArib,
      input,
      timeoutMs: 3_000,
      onLogo: () => false,
    });
    expect(result.end).toBe('timeout');
    expect(result.received).toBe(3);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(input.destroyed).toBe(true);
  });

  it('呼び出し側の中断（ロックを失った・停止）で止める', async () => {
    const controller = new AbortController();
    const result = await collectLogos({
      command: fakeArib,
      input: new PassThrough(),
      timeoutMs: 10_000,
      signal: controller.signal,
      onLogo: () => {
        controller.abort();
        return false;
      },
    });
    expect(result.end).toBe('aborted');
  });

  it('入力が途中で切れたらinterrupted（受信を高い優先度の利用者に取られた形）', async () => {
    const input = new PassThrough();
    setTimeout(() => input.destroy(new Error('aborted')), 150);
    const result = await collectLogos({
      command: fakeArib,
      input,
      timeoutMs: 10_000,
      onLogo: () => false,
    });
    expect(result.end).toBe('interrupted');
  });

  it('onLogoは1件ずつ、終わるのを待ってから次へ渡す（保存が追いつかなくても順番が崩れない）', async () => {
    const order: string[] = [];
    await collectLogos({
      command: fakeArib,
      input: Readable.from([]),
      timeoutMs: 10_000,
      onLogo: async (logo) => {
        order.push(`start-${logo.type}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push(`end-${logo.type}`);
        return false;
      },
    });
    expect(order).toEqual(['start-5', 'end-5', 'start-3', 'end-3', 'start-5', 'end-5']);
  });

  it('道具が見つからなければ例外', async () => {
    await expect(
      collectLogos({
        command: join(dir, 'no-such-command'),
        input: new PassThrough(),
        timeoutMs: 1_000,
        onLogo: () => false,
      }),
    ).rejects.toThrow(/ENOENT/);
  });
});
