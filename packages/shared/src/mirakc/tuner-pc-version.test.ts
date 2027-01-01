import { describe, expect, it } from 'vitest';
import { readTunerPcVersion } from './remote-host';

const BASE = 'http://192.0.2.2:40772';
const respond = (status: number, body: string) => () =>
  Promise.resolve(new Response(body, { status }));

describe('readTunerPcVersion', () => {
  it('内容を読む', async () => {
    const body = { version: '0.12.0', tunerPcHash: 'a'.repeat(64) };
    const fetch = respond(200, JSON.stringify(body));
    expect(await readTunerPcVersion(BASE, { fetch })).toEqual(body);
  });
  it('公開していないマシン（404、形が違う）はnull', async () => {
    expect(await readTunerPcVersion(BASE, { fetch: respond(404, '') })).toBeNull();
    expect(await readTunerPcVersion(BASE, { fetch: respond(200, '<html>') })).toBeNull();
    expect(await readTunerPcVersion(BASE, { fetch: respond(200, '{}') })).toBeNull();
  });
  it('今回は分からないときはundefined', async () => {
    expect(await readTunerPcVersion(BASE, { fetch: respond(500, '') })).toBeUndefined();
    const fetch = () => Promise.reject(new Error('offline'));
    expect(await readTunerPcVersion(BASE, { fetch })).toBeUndefined();
  });
});
