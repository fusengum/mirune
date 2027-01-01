import { describe, expect, it } from 'vitest';
import { fetchUpstreamPrograms, serviceKeyOf } from './upstream-programs';

/* ネットワーク越しのマシンの番組情報を読む（docs/design/epg-sources.md §2.1） */

const MIN = 60_000;

const program = (networkId: number, serviceId: number, eventId: number) => ({
  id: networkId * 10 ** 10 + serviceId * 10 ** 5 + eventId,
  eventId,
  serviceId,
  networkId,
  startAt: Date.UTC(2026, 10, 12, 3, 0) + eventId * 30 * MIN,
  duration: 30 * MIN,
  isFree: true,
  name: `番組${eventId}`,
});

const fakeFetch =
  (body: unknown, status = 200): typeof fetch =>
  (input) => {
    expect(input).toEqual(new URL('http://upstream.test:40772/api/programs'));
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };

describe('fetchUpstreamPrograms', () => {
  it('全局分を読み、局（ネットワークID×100000＋サービスID）ごとに分ける', async () => {
    const got = await fetchUpstreamPrograms('http://upstream.test:40772', {
      fetch: fakeFetch([program(4, 101, 1), program(4, 101, 2), program(11, 101, 1)]),
    });
    expect([...got.byService.keys()].sort((x, y) => x - y)).toEqual([400101, 1100101]);
    expect(got.byService.get(400101)?.map((p) => p.eventId)).toEqual([1, 2]);
    expect(got.invalid).toBe(0);
  });

  it('映像の種類・stream_content・component_typeがnullの番組も読む', async () => {
    const nullVideo = {
      ...program(11, 151, 3),
      video: { type: null, resolution: '1080i', streamContent: null, componentType: null },
    };
    const got = await fetchUpstreamPrograms('http://upstream.test:40772', {
      fetch: fakeFetch([nullVideo]),
    });
    expect(got.byService.get(1100151)?.[0]?.video).toEqual(nullVideo.video);
  });

  it('形の合わない番組は除いて数え、ほかの番組は使う', async () => {
    const got = await fetchUpstreamPrograms('http://upstream.test:40772', {
      fetch: fakeFetch([program(4, 101, 1), { ...program(4, 101, 2), startAt: 'x' }, 'broken']),
    });
    expect(got.byService.get(400101)).toHaveLength(1);
    expect(got.invalid).toBe(2);
  });

  it('HTTPのエラーや一覧でない応えは例外にする', async () => {
    await expect(
      fetchUpstreamPrograms('http://upstream.test:40772', { fetch: fakeFetch([], 503) }),
    ).rejects.toThrow('HTTP 503');
    await expect(
      fetchUpstreamPrograms('http://upstream.test:40772', { fetch: fakeFetch({}) }),
    ).rejects.toThrow('一覧ではない');
  });

  it('serviceKeyOfは局の行のmirakc_service_idと同じ式', () => {
    expect(serviceKeyOf({ networkId: 32736, serviceId: 1024 })).toBe(3273601024);
  });
});
