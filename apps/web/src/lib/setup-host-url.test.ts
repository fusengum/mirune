import { describe, expect, it, vi } from 'vitest';

vi.mock('./db', () => ({ getDb: () => undefined }));
const { hostCreateSchema, hostUpdateSchema } = await import('./setup');

const accepts = (baseUrl: string) =>
  hostCreateSchema.safeParse({ kind: 'mirakurun', baseUrl }).success &&
  hostUpdateSchema.safeParse({ baseUrl }).success;

describe('ネットワーク越しのマシンのURL', () => {
  it('httpとhttpsのURLは受け付ける', () => {
    expect(accepts('http://192.0.2.30:40772')).toBe(true);
    expect(accepts('https://tuner-pc.example:40772/')).toBe(true);
    expect(accepts('http://[2001:db8::1]:40772')).toBe(true);
  });

  it('http・https以外と、受信コマンドに入れられない文字を含むものは断る', () => {
    for (const url of [
      "http://192.0.2.30:40772/'",
      "http://192.0.2.30:40772/'$(id)'",
      'http://192.0.2.30:40772/"x"',
      'http://192.0.2.30:40772/`id`',
      'http://192.0.2.30:40772/$HOME',
      'http://192.0.2.30:40772/;id',
      'http://192.0.2.30:40772/a b',
      'http://192.0.2.30:40772/a\\b',
      'http://192.0.2.30:40772/a|b',
      'file:///etc/passwd',
      'ftp://192.0.2.30/',
    ]) {
      expect(accepts(url), url).toBe(false);
    }
  });
});
