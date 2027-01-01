import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MirakcEvent } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { eventActions, runEventLoop, runEventLoops } from './events';

describe('eventActions', () => {
  const ev = (name: MirakcEvent['name'], data: object) => ({ name, data }) as MirakcEvent;

  it('record-started、startedは突き合わせの合図', () => {
    const data = { recorder: 'ch_1', recordId: 1793995200 };
    expect(eventActions(ev('timeshift.record-started', data))).toEqual([
      { kind: 'reconcile', recorder: 'ch_1' },
    ]);
    expect(eventActions(ev('timeshift.started', { recorder: 'ch_1' }))).toEqual([
      { kind: 'reconcile', recorder: 'ch_1' },
    ]);
  });

  it('stoppedは異常の数え上げと突き合わせ', () => {
    expect(eventActions(ev('timeshift.stopped', { recorder: 'ch_1' }))).toEqual([
      { kind: 'recorder-stopped', recorder: 'ch_1' },
      { kind: 'reconcile', recorder: 'ch_1' },
    ]);
  });

  it('record-updatedはrecordIdが録画IDではないので無視する', () => {
    expect(
      eventActions(ev('timeshift.record-updated', { recorder: 'ch_1', recordId: 1793983445 })),
    ).toEqual([]);
  });

  it('record-endedは出たときだけ合図の1つとして扱う（頼らない）', () => {
    expect(eventActions(ev('timeshift.record-ended', { recorder: 'ch_1', recordId: 1 }))).toEqual([
      { kind: 'reconcile', recorder: 'ch_1' },
    ]);
  });

  it('EPGの更新は局ごとの取り込み、他は何もしない', () => {
    expect(eventActions(ev('epg.programs-updated', { serviceId: 3273801040 }))).toEqual([
      { kind: 'epg', serviceId: 3273801040 },
    ]);
    expect(eventActions(ev('tuner.status-changed', { tunerIndex: 0 }))).toEqual([]);
    expect(
      eventActions(
        ev('timeshift.timeline', { recorder: 'ch_1', startTime: null, endTime: null, duration: 0 }),
      ),
    ).toEqual([]);
  });
});

describe('runEventLoop', () => {
  const mock = new MockMirakc();
  let url: string;
  let controller: AbortController;

  beforeEach(async () => {
    url = await mock.start();
    controller = new AbortController();
  });
  afterEach(async () => {
    controller.abort();
    await mock.stop();
    mock.connections = 0;
  });

  const until = async (predicate: () => boolean) => {
    const limit = Date.now() + 10_000;
    while (!predicate()) {
      if (Date.now() > limit) throw new Error('待っても起きなかった');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  const start = (extra: { onOpen?: () => void; idleTimeoutMs?: number } = {}) => {
    const events: MirakcEvent[] = [];
    const done = runEventLoop({
      baseUrl: url,
      signal: controller.signal,
      log: pino({ level: 'silent' }),
      backoffMinMs: 20,
      backoffMaxMs: 100,
      idleTimeoutMs: extra.idleTimeoutMs ?? 60_000,
      onOpen: extra.onOpen ?? (() => undefined),
      onEvent: (event) => events.push(event),
    });
    return { events, done };
  };

  it('イベントを受け、切れたらつなぎ直し、つながるたびにonOpenを呼ぶ', async () => {
    let opened = 0;
    const { events, done } = start({ onOpen: () => (opened += 1) });
    await until(() => mock.sseClients === 1);
    mock.emit('timeshift.record-started', { recorder: 'ch_1', recordId: 1 });
    await until(() => events.length === 1);

    mock.dropConnections();
    await until(() => mock.connections === 2 && mock.sseClients === 1);
    mock.emit('timeshift.started', { recorder: 'ch_1' });
    await until(() => events.length === 2);
    expect(opened).toBe(2);

    controller.abort();
    await done;
  });

  it('つながらない間は待ちを延ばしながら試し続け、つながったら戻る', async () => {
    mock.eventsDown = true;
    let opened = 0;
    const { done } = start({ onOpen: () => (opened += 1) });
    // 断られた回数が増えるのを待つ（実時間で待たず、つなぎ直しの試行が続いたことで確かめる）
    await until(() => mock.eventsRefused >= 3);
    expect(opened).toBe(0);
    mock.eventsDown = false;
    await until(() => opened === 1);
    controller.abort();
    await done;
  });

  it('何も届かないままidleTimeoutMsが過ぎたら、つなぎ直す', async () => {
    const { done } = start({ idleTimeoutMs: 150 });
    await until(() => mock.connections >= 2);
    controller.abort();
    await done;
  });
});

describe('runEventLoops（全録のチューナー別のmirakcごとの /events）', () => {
  const a = new MockMirakc();
  const b = new MockMirakc();
  let urls: string[];
  let controller: AbortController;

  beforeEach(async () => {
    urls = [await a.start(), await b.start()];
    controller = new AbortController();
  });
  afterEach(async () => {
    controller.abort();
    await a.stop();
    await b.stop();
  });

  const until = async (predicate: () => boolean) => {
    const limit = Date.now() + 10_000;
    while (!predicate()) {
      if (Date.now() > limit) throw new Error('待っても起きなかった');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  it('チューナー別のmirakcごとにつなぎ、1つが切れてもほかは受け続け、なくなったチューナー別のmirakcは切る', async () => {
    let endpoints = urls;
    const opened: string[] = [];
    const events: string[] = [];
    const done = runEventLoops({
      endpoints: () => Promise.resolve(endpoints),
      refreshMs: 30,
      signal: controller.signal,
      log: pino({ level: 'silent' }),
      backoffMinMs: 20,
      backoffMaxMs: 100,
      idleTimeoutMs: 60_000,
      onOpen: (endpoint) => opened.push(endpoint),
      onEvent: (event) => {
        if (event.name === 'timeshift.started') events.push(event.data.recorder);
      },
    });
    // sseClientsは受け側（mirakc）の数。onOpenは接続側が応答を読んでから呼ぶので、そちらも待つ
    await until(() => a.sseClients === 1 && b.sseClients === 1 && opened.length === 2);
    expect([...opened].sort()).toEqual([...urls].sort());

    a.dropConnections();
    b.emit('timeshift.started', { recorder: 'ch_b' });
    await until(() => events.includes('ch_b'));
    await until(() => a.sseClients === 1);
    a.emit('timeshift.started', { recorder: 'ch_a' });
    await until(() => events.includes('ch_a'));

    // b のチューナー別のmirakcがなくなった
    endpoints = [urls[0] ?? ''];
    await until(() => b.sseClients === 0);
    expect(a.sseClients).toBe(1);

    controller.abort();
    await done;
    await until(() => a.sseClients === 0);
  });
});
