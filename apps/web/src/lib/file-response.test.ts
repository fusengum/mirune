import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTENT_LENGTH_HINT, fileResponse, parseRange } from './file-response';

describe('parseRange', () => {
  it.each([
    ['bytes=0-3', { start: 0, end: 3 }],
    ['bytes=4-', { start: 4, end: 9 }],
    ['bytes=-3', { start: 7, end: 9 }],
    ['bytes=5-100', { start: 5, end: 9 }],
  ])('%s', (header, expected) => {
    expect(parseRange(header, 10)).toEqual(expected);
  });

  it.each(['bytes=10-', 'bytes=5-2', 'bytes=0-1,3-4', 'items=0-1', 'bytes=-', 'bytes=-0'])(
    '%sは読めない',
    (header) => {
      expect(parseRange(header, 10)).toBeNull();
    },
  );
});

describe('fileResponse', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirune-file-'));
    await writeFile(join(dir, 'a.bin'), '0123456789');
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const options = { contentType: 'video/mp4', cacheControl: 'no-store', range: null };

  it('全体を返す。Content-Lengthと同じ値の印（Next.jsが外す分を本番の前処理が戻す）も付く', async () => {
    const response = await fileResponse(join(dir, 'a.bin'), options);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('10');
    expect(response.headers.get(CONTENT_LENGTH_HINT)).toBe('10');
    expect(await response.text()).toBe('0123456789');
  });

  it('Rangeは206で、その範囲だけ返す（印も範囲の長さ）', async () => {
    const response = await fileResponse(join(dir, 'a.bin'), { ...options, range: 'bytes=2-4' });
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 2-4/10');
    expect(response.headers.get('content-length')).toBe('3');
    expect(response.headers.get(CONTENT_LENGTH_HINT)).toBe('3');
    expect(await response.text()).toBe('234');
  });

  it('範囲の外は416、ファイルがなければ404', async () => {
    expect(
      (await fileResponse(join(dir, 'a.bin'), { ...options, range: 'bytes=20-' })).status,
    ).toBe(416);
    expect((await fileResponse(join(dir, 'none.bin'), options)).status).toBe(404);
    expect((await fileResponse(dir, options)).status).toBe(404);
  });

  it('小さなファイル（inMemoryLimit以下）は一括で返し、Content-Lengthを付ける。Rangeと大きなファイルは従来どおり', async () => {
    const whole = await fileResponse(join(dir, 'a.bin'), {
      contentType: 'video/mp4',
      cacheControl: 'no-store',
      range: null,
      inMemoryLimit: 1024,
    });
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-length')).toBe('10');
    expect(await whole.text()).toBe('0123456789');

    const ranged = await fileResponse(join(dir, 'a.bin'), {
      contentType: 'video/mp4',
      cacheControl: 'no-store',
      range: 'bytes=2-4',
      inMemoryLimit: 1024,
    });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe('234');

    const large = await fileResponse(join(dir, 'a.bin'), {
      contentType: 'video/mp4',
      cacheControl: 'no-store',
      range: null,
      inMemoryLimit: 5,
    });
    expect(large.status).toBe(200);
    expect(await large.text()).toBe('0123456789');
  });

  describe('ダウンロード用（validators、headOnly、headers）', () => {
    const base = { contentType: 'video/mp2t', cacheControl: 'no-store' };

    it('強いETagとLast-Modifiedを付け、追加のヘッダーも付く', async () => {
      const response = await fileResponse(join(dir, 'a.bin'), {
        ...base,
        range: null,
        validators: { ifRange: null },
        headers: { 'content-disposition': 'attachment; filename="a.ts"' },
      });
      expect(response.status).toBe(200);
      const etag = response.headers.get('etag') ?? '';
      expect(etag).toMatch(/^"f-10-\d+"$/);
      expect(response.headers.get('last-modified')).toMatch(/GMT$/);
      expect(response.headers.get('content-disposition')).toBe('attachment; filename="a.ts"');
      await response.arrayBuffer();
    });

    it('再開：If-RangeがETagと一致すれば続きを返し、一致しなければ全体を返す', async () => {
      const first = await fileResponse(join(dir, 'a.bin'), {
        ...base,
        range: null,
        validators: { ifRange: null },
      });
      const etag = first.headers.get('etag') ?? '';
      await first.arrayBuffer();

      const resumed = await fileResponse(join(dir, 'a.bin'), {
        ...base,
        range: 'bytes=4-',
        validators: { ifRange: etag },
      });
      expect(resumed.status).toBe(206);
      expect(resumed.headers.get('content-range')).toBe('bytes 4-9/10');
      expect(await resumed.text()).toBe('456789');

      const changed = await fileResponse(join(dir, 'a.bin'), {
        ...base,
        range: 'bytes=4-',
        validators: { ifRange: '"f-10-1"' },
      });
      expect(changed.status).toBe(200);
      expect(await changed.text()).toBe('0123456789');
    });

    it('HEADは本体を読まず、大きさと範囲だけ返す。範囲外は416', async () => {
      const whole = await fileResponse(join(dir, 'a.bin'), {
        ...base,
        range: null,
        headOnly: true,
      });
      expect(whole.status).toBe(200);
      expect(whole.headers.get('content-length')).toBe('10');
      expect(await whole.text()).toBe('');
      const ranged = await fileResponse(join(dir, 'a.bin'), {
        ...base,
        range: 'bytes=2-4',
        headOnly: true,
      });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get('content-length')).toBe('3');
      expect(
        (await fileResponse(join(dir, 'a.bin'), { ...base, range: 'bytes=20-', headOnly: true }))
          .status,
      ).toBe(416);
    });
  });
});
