import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { channels, programMedia, programs } from '@mirune/shared/db';
import { createMirakcAClient, createMirakcClient } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { EMPTY_RING_CONFIRM_MS, reconcileAll, reconcileRecorder } from './reconcile';
import { withRecording } from '@mirune/shared/testing';

/*
 * 全録を日テレだけにしたとき、全録をやめた局（NHK）の放送画質の行が、読めないまま「残っている」にならない。
 */

let world: World;
const mock = new MockMirakc();
let url: string;
let nhkChannelId: number;
let programSeq = 0;

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
  const [nhk] = await world.db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: 3273601024,
      name: 'NHK総合１',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: false,
    })
    .returning({ id: channels.id });
  if (nhk === undefined) throw new Error('準備に失敗した');
  nhkChannelId = nhk.id;
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mock.reset();
  // Aのrecorderは日テレだけ
  mock.addRecorder({
    name: 'ch_3273801040',
    serviceId: 1040,
    networkId: 32738,
    mirakcServiceId: 3273801040,
    recording: true,
  });
});

async function addBroadcast(
  channelId: number,
  recorder: string,
  status: 'recording' | 'available' | 'copied',
) {
  const n = ++programSeq;
  const id = 900_000_000_000 + n;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: n,
      startAt: new Date(Date.UTC(2026, 10, 6, 10, 0)),
      endAt: new Date(Date.UTC(2026, 10, 6, 11, 0)),
      durationMs: 3_600_000,
      name: `番組${n}`,
    });
  const [row] = await world.db
    .insert(programMedia)
    .values(
      await withRecording(world.db, {
        programId: id,
        kind: 'broadcast',
        status,
        mirakcRecorder: recorder,
        mirakcRecordId: 1_790_000_000 + n,
        recordedFrom: new Date(Date.UTC(2026, 10, 6, 10, 0)),
      }),
    )
    .returning({ id: programMedia.id });
  if (row === undefined) throw new Error('実体を作れなかった');
  return row.id;
}

const statusOf = async (id: number) =>
  (await world.db.select().from(programMedia).where(eq(programMedia.id, id)))[0]?.status;

describe('全録をやめた局の放送画質', () => {
  it('recorder一覧にない局の「録画中」「残っている」は、上書き済みにする。コピー済みは変えない', async () => {
    const recording = await addBroadcast(nhkChannelId, 'ch_3273601024', 'recording');
    const available = await addBroadcast(nhkChannelId, 'ch_3273601024', 'available');
    const copied = await addBroadcast(nhkChannelId, 'ch_3273601024', 'copied');

    await reconcileAll(world.deps({ client: createMirakcClient({ baseUrl: url }) }));

    expect(await statusOf(recording)).toBe('overwritten');
    expect(await statusOf(available)).toBe('overwritten');
    expect(await statusOf(copied)).toBe('copied');
  });

  it('Aに応えがないときは何も変えない（読めないだけで、全録をやめたとは限らない）', async () => {
    const available = await addBroadcast(nhkChannelId, 'ch_3273601024', 'available');
    mock.apiDown = true;
    await expect(
      reconcileAll(world.deps({ client: createMirakcClient({ baseUrl: url }) })),
    ).rejects.toThrow();
    expect(await statusOf(available)).toBe('available');
  });
});

describe('全録のチューナー別のmirakcの形（docs/design/timeshift-hot-change.md §4.8）', () => {
  const shardB = new MockMirakc();
  let urlB: string;

  beforeAll(async () => {
    urlB = await shardB.start();
  });
  afterAll(async () => {
    await shardB.stop();
  });
  beforeEach(() => {
    shardB.reset();
    // NHKの録画器は、もう1つのチューナー別のmirakcにある
    shardB.addRecorder({
      name: 'ch_3273601024',
      serviceId: 1024,
      networkId: 32736,
      mirakcServiceId: 3273601024,
      recording: true,
    });
  });

  /** チューナー別のmirakcの一覧（layout.tsv）を、2つの模擬mirakcのポートで作る。baseUrlのホストにチューナー別のmirakcのポートを付けて読む */
  const shardedClient = () =>
    createMirakcAClient({
      baseUrl: url,
      stateDir: '/var/lib/mirune/mirakc-a',
      readText: () => Promise.resolve(`t1\t${new URL(url).port}\nt2\t${new URL(urlB).port}\n`),
    });

  it('録画器のあるチューナー別のmirakcに送って突き合わせる（ほかのチューナー別のmirakcの局を、全録をやめたとみなさない）', async () => {
    const copied = await addBroadcast(nhkChannelId, 'ch_3273601024', 'copied');
    const summaries = await reconcileAll(world.deps({ client: shardedClient() }));
    // 2つのチューナー別のmirakcの録画器をどちらも突き合わせる（全録をやめた局の扱いにはならない）
    expect(summaries.map((s) => s.recorder).sort()).toEqual(['ch_3273601024', 'ch_3273801040']);
    expect(shardB.recordsRequests).toBeGreaterThan(0);
    expect(await statusOf(copied)).toBe('copied');
  });

  it('1つのチューナー別のmirakcが応えないときは何も変えない（起こし直しているチューナー別のmirakcの局を、やめたとみなさない）', async () => {
    const available = await addBroadcast(nhkChannelId, 'ch_3273601024', 'available');
    shardB.apiDown = true;
    await expect(reconcileAll(world.deps({ client: shardedClient() }))).rejects.toThrow();
    expect(await statusOf(available)).toBe('available');
  });

  it('チューナー別のmirakcの一覧がなければ（1プロセスの形）、今のmirakc-aのURLだけを読む', async () => {
    const recording = await addBroadcast(nhkChannelId, 'ch_3273601024', 'recording');
    const client = createMirakcAClient({
      baseUrl: url,
      stateDir: '/var/lib/mirune/mirakc-a',
      readText: () => Promise.resolve(null),
    });
    const summaries = await reconcileAll(world.deps({ client }));
    // 1プロセスの形では、NHKの録画器は（もう1つの模擬mirakcにあっても）読まない。全録をやめた局になる
    expect(summaries.map((s) => s.recorder)).toEqual(['ch_3273801040']);
    expect(shardB.recordsRequests).toBe(0);
    expect(await statusOf(recording)).toBe('overwritten');
  });
});

describe('記録の一覧が一時的に0件のとき', () => {
  const NHK = 'ch_3273601024';
  const nhkRecorder = (over: { numRecords?: number; recordId?: number } = {}) => {
    mock.addRecorder({
      name: NHK,
      serviceId: 1024,
      networkId: 32736,
      mirakcServiceId: 3273601024,
      recording: true,
      ...(over.numRecords === undefined ? {} : { numRecords: over.numRecords }),
      records:
        over.recordId === undefined
          ? []
          : [
              {
                id: over.recordId,
                program: {
                  id: 1,
                  eventId: 1,
                  serviceId: 1024,
                  networkId: 32736,
                  startAt: 0,
                  duration: 1,
                },
                startTime: Date.UTC(2026, 10, 6, 12, 0),
                duration: 60_000,
                size: 1,
                recording: true,
              },
            ],
    });
  };
  const reconcileAt = (at: number) =>
    reconcileRecorder(
      world.deps({ client: createMirakcClient({ baseUrl: url }), now: () => new Date(at) }),
      NHK,
    );

  it('1回の0件では上書きにしない。0件が続けば上書きにする', async () => {
    const available = await addBroadcast(nhkChannelId, NHK, 'available');
    nhkRecorder();
    const t0 = Date.UTC(2026, 10, 7, 0, 0);
    expect((await reconcileAt(t0)).overwritten).toBe(0);
    expect(await statusOf(available)).toBe('available');
    expect((await reconcileAt(t0 + EMPTY_RING_CONFIRM_MS - 1)).overwritten).toBe(0);
    expect(await statusOf(available)).toBe('available');
    expect((await reconcileAt(t0 + EMPTY_RING_CONFIRM_MS)).overwritten).toBe(1);
    expect(await statusOf(available)).toBe('overwritten');
  });

  it('記録が戻れば、0件の続きは数え直す', async () => {
    const available = await addBroadcast(nhkChannelId, NHK, 'available');
    const t0 = Date.UTC(2026, 10, 7, 0, 0);
    nhkRecorder();
    await reconcileAt(t0);
    nhkRecorder({ recordId: 1_790_009_999 });
    await reconcileAt(t0 + 60_000);
    // 一覧に記録があるので、ない記録はふつうに上書きとみなす
    expect(await statusOf(available)).toBe('overwritten');
    await world.db
      .update(programMedia)
      .set({ status: 'available' })
      .where(eq(programMedia.id, available));
    nhkRecorder();
    expect((await reconcileAt(t0 + EMPTY_RING_CONFIRM_MS)).overwritten).toBe(0);
    expect(await statusOf(available)).toBe('available');
  });

  it('recorderが記録を持つと言っているのに一覧が0件なら、上書きにしない', async () => {
    const available = await addBroadcast(nhkChannelId, NHK, 'available');
    nhkRecorder({ numRecords: 5 });
    const t0 = Date.UTC(2026, 10, 7, 0, 0);
    await reconcileAt(t0);
    expect((await reconcileAt(t0 + 2 * EMPTY_RING_CONFIRM_MS)).overwritten).toBe(0);
    expect(await statusOf(available)).toBe('available');
  });
});
