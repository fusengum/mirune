import { ensureTestViewer } from '@mirune/shared/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import {
  channels,
  createReservation,
  keeps,
  programs,
  recordings,
  reservations,
  upsertBroadcastPrograms,
  watchStates,
} from '@mirune/shared/db';
import {
  type MirakcProgram,
  type MirakcTimeshiftRecord,
  createMirakcClient,
} from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { fillSharedPrograms, importEpg } from './epg-import';
import { reconcileAll } from './reconcile';

/*
 * 番組の番号の付け方（docs/design/program-identity.md）：番組の番号はMiruneが振り、放送の番号（mirakcの番組ID）は
 * 局が使い回すので、番組の行は「放送の番号が同じで開始の差が24時間未満」のときだけ同じ放送として更新する。
 */

const NID = 32738;
const SID = 1040;
const MIRAKC_SERVICE_ID = NID * 100000 + SID;
const RECORDER = `ch_${MIRAKC_SERVICE_ID}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const broadcastId = (eventId: number) => NID * 10 ** 10 + SID * 10 ** 5 + eventId;

let world: World;
const mock = new MockMirakc();
let url: string;
let channelId: number;

const mirakcProgram = (
  eventId: number,
  startAt: number,
  name: string,
  duration = 30 * 60_000,
): MirakcProgram => ({
  id: broadcastId(eventId),
  eventId,
  serviceId: SID,
  networkId: NID,
  startAt,
  duration,
  name,
});

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
  const [row] = await world.db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.mirakcServiceId, MIRAKC_SERVICE_ID));
  if (row === undefined) throw new Error('準備に失敗した');
  channelId = row.id;
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mock.reset();
});

const client = () => createMirakcClient({ baseUrl: url });
const setEpg = (list: MirakcProgram[]) => mock.programs.set(MIRAKC_SERVICE_ID, list);
const importAll = () => importEpg(world.deps({ client: client() }), null);
const rowsOf = (eventId: number) =>
  world.db
    .select()
    .from(programs)
    .where(eq(programs.mirakcProgramId, broadcastId(eventId)))
    .orderBy(asc(programs.id));

describe('番組情報の取り込みと番組の番号', () => {
  it('同じ放送の時刻の変更（24時間未満）は、同じ行を更新する', async () => {
    const start = Date.now() + 2 * HOUR;
    setEpg([mirakcProgram(1, start, '番組')]);
    await importAll();
    const [first] = await rowsOf(1);
    setEpg([mirakcProgram(1, start + 30 * 60_000, '番組（延長）', 60 * 60_000)]);
    await importAll();
    const rows = await rowsOf(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first?.id,
      name: '番組（延長）',
      startAt: new Date(start + 30 * 60_000),
    });
  });

  it('まだ終わっていない番組が24時間以上動いても、同じ行を更新する', async () => {
    const start = Date.now() + 2 * DAY;
    setEpg([mirakcProgram(2, start, '番組')]);
    await importAll();
    const [first] = await rowsOf(2);
    setEpg([mirakcProgram(2, start + 3 * DAY, '番組')]);
    await importAll();
    const rows = await rowsOf(2);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first?.id, startAt: new Date(start + 3 * DAY) });
  });

  it('局が放送の番号を使い回しても、古い番組を上書きせず、新しい行を作る。古い番組の残す・続きの位置・予約は変わらない', async () => {
    const user = await ensureTestViewer(world.db);
    const oldStart = Date.now() - 4 * DAY;
    setEpg([mirakcProgram(3, oldStart, '古い番組')]);
    await importAll();
    const [old] = await rowsOf(3);
    if (old === undefined) throw new Error('準備に失敗した');
    await world.db.insert(keeps).values({ programId: old.id });
    await world.db
      .insert(watchStates)
      .values({ programId: old.id, userId: user.id, positionMs: 12_345 });
    const [done] = await world.db
      .insert(reservations)
      .values({
        programId: old.id,
        channelId,
        mode: 'timeshift',
        backend: 'none',
        status: 'finished',
        startAt: old.startAt,
        endAt: old.endAt,
      })
      .returning();

    // 局が同じ番号を別の番組に付けて、また流してきた
    const newStart = Date.now() + 3 * HOUR;
    setEpg([mirakcProgram(3, newStart, '新しい番組')]);
    await importAll();

    const rows = await rowsOf(3);
    expect(rows).toHaveLength(2);
    const fresh = rows.find((row) => row.id !== old.id);
    expect(fresh).toMatchObject({ name: '新しい番組', startAt: new Date(newStart) });
    expect(fresh?.id).toBeLessThan(10 ** 10);
    // 古い番組は、名前・時刻とも変わらない
    const [oldAfter] = await world.db.select().from(programs).where(eq(programs.id, old.id));
    expect(oldAfter).toMatchObject({ name: '古い番組', startAt: old.startAt, endAt: old.endAt });
    // 古い番組に付いた「残す」「続きの位置」「予約」は、そのまま古い番組に付いている
    expect((await world.db.select().from(keeps)).map((k) => k.programId)).toEqual([old.id]);
    expect(await world.db.select().from(watchStates)).toMatchObject([
      { programId: old.id, positionMs: 12_345 },
    ]);
    expect((await world.db.select().from(reservations))[0]).toMatchObject({
      id: done?.id,
      programId: old.id,
    });

    // 取り込み直しても、行は増えない
    await importAll();
    expect(await rowsOf(3)).toHaveLength(2);

    // 録画済みの予約が残っていても、新しい番組は予約できる
    const created = await createReservation(world.db, fresh?.id ?? 0, {
      archiveRoot: world.archiveRoot,
    });
    expect(created.status).toBe('created');
  });

  it('イベントIDの振り直しは、新しい番号の行ができ、古い行は残る', async () => {
    const start = Date.now() + 2 * HOUR;
    setEpg([mirakcProgram(4, start, '番組')]);
    await importAll();
    setEpg([mirakcProgram(5, start, '番組')]);
    await importAll();
    expect(await rowsOf(4)).toHaveLength(1);
    expect(await rowsOf(5)).toHaveLength(1);
    expect(await world.db.select().from(programs)).toHaveLength(2);
  });
});

describe('局ごとのロック', () => {
  it('同じ番組を同時に書いても1行になる', async () => {
    const start = new Date(Date.now() + 2 * HOUR);
    const input = {
      mirakcProgramId: broadcastId(6),
      values: {
        eventId: 6,
        startAt: start,
        endAt: new Date(start.getTime() + 30 * 60_000),
        durationMs: 30 * 60_000,
        name: '番組',
      },
    };
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        upsertBroadcastPrograms(world.db, channelId, [input], {
          now: new Date(),
          allowUnfinished: true,
          onMatch: { name: sql`excluded.name` },
        }),
      ),
    );
    expect(await rowsOf(6)).toHaveLength(1);
    expect(new Set(results.flat()).size).toBe(1);
  });

  it('番組情報の取り込みと録画の突き合わせが同時に動いても、同じ放送が2行にならない', async () => {
    for (let round = 0; round < 5; round += 1) {
      const eventId = 100 + round;
      const start = Date.now() - 3 * HOUR + round * 1000;
      const program = mirakcProgram(eventId, start, `番組${round}`);
      const record: MirakcTimeshiftRecord = {
        id: Math.floor(start / 1000),
        program,
        startTime: start,
        duration: 30 * 60_000,
        size: 1_000_000,
        recording: false,
      };
      mock.reset();
      setEpg([program]);
      mock.addRecorder({
        name: RECORDER,
        serviceId: SID,
        networkId: NID,
        mirakcServiceId: MIRAKC_SERVICE_ID,
        records: [record],
      });
      await Promise.all([
        importEpg(world.deps({ client: client() }), null),
        reconcileAll(world.deps({ client: client() })),
      ]);
      expect(await rowsOf(eventId)).toHaveLength(1);
    }
  });
});

describe('録画の突き合わせと番組の番号', () => {
  it('古い記録は、同じ番号の先の番組に当てず、新しい行を作る', async () => {
    // 先の番組（3日後）が番組情報で入っている
    const future = Date.now() + 3 * DAY;
    setEpg([mirakcProgram(7, future, '先の番組')]);
    await importAll();
    const [later] = await rowsOf(7);
    // 同じ番号の古い番組の記録がリングに残っている
    const past = Date.now() - 2 * HOUR;
    const program = mirakcProgram(7, past, '古い番組の記録');
    mock.addRecorder({
      name: RECORDER,
      serviceId: SID,
      networkId: NID,
      mirakcServiceId: MIRAKC_SERVICE_ID,
      records: [
        {
          id: Math.floor(past / 1000),
          program,
          startTime: past,
          duration: 30 * 60_000,
          size: 1_000_000,
          recording: false,
        },
      ],
    });
    await reconcileAll(world.deps({ client: client() }));

    const rows = await rowsOf(7);
    expect(rows).toHaveLength(2);
    const [laterAfter] = await world.db
      .select()
      .from(programs)
      .where(eq(programs.id, later?.id ?? 0));
    expect(laterAfter).toMatchObject({ name: '先の番組', startAt: new Date(future) });
    const [recording] = await world.db.select().from(recordings);
    const owner = rows.find((row) => row.id === recording?.programId);
    expect(owner).toMatchObject({ name: '古い番組の記録', startAt: new Date(past) });
    expect(owner?.id).not.toBe(later?.id);
  });

  it('その記録の録画の行がすでにあれば、番組の時刻が変わっても同じ番組を使う', async () => {
    const start = Date.now() - 2 * HOUR;
    const program = mirakcProgram(8, start, '番組');
    const record: MirakcTimeshiftRecord = {
      id: Math.floor(start / 1000),
      program,
      startTime: start,
      duration: 30 * 60_000,
      size: 1_000_000,
      recording: false,
    };
    mock.addRecorder({
      name: RECORDER,
      serviceId: SID,
      networkId: NID,
      mirakcServiceId: MIRAKC_SERVICE_ID,
      records: [record],
    });
    await reconcileAll(world.deps({ client: client() }));
    const [first] = await rowsOf(8);
    // 番組情報の取り込みが、時刻を24時間以上先へ動かした（まだ終わっていない扱いではないが、行は同じ）
    await world.db
      .update(programs)
      .set({ startAt: new Date(start + 2 * DAY), endAt: new Date(start + 2 * DAY + 30 * 60_000) })
      .where(eq(programs.id, first?.id ?? 0));
    await reconcileAll(world.deps({ client: client() }));
    expect(await rowsOf(8)).toHaveLength(1);
    expect(await world.db.select().from(recordings)).toHaveLength(1);
  });
});

describe('イベント共有の結合', () => {
  it('放送の番号の一致と開始の差24時間未満で、本チャンネルの番組を引く', async () => {
    const main = broadcastId(9);
    const sub = NID * 10 ** 10 + 1041 * 10 ** 5 + 9;
    const base = {
      channelId,
      eventId: 9,
      durationMs: 30 * 60_000,
      description: null,
    };
    const t = (ms: number) => ({
      startAt: new Date(ms),
      endAt: new Date(ms + 30 * 60_000),
    });
    const oldMs = Date.now() - 12 * HOUR;
    const newMs = Date.now() + 2 * HOUR;
    await world.db
      .insert(programs)
      .overridingSystemValue()
      .values([
        { ...base, ...t(oldMs), mirakcProgramId: main, name: '古い本編' },
        { ...base, ...t(newMs), mirakcProgramId: main, name: '新しい本編' },
        {
          ...base,
          ...t(oldMs),
          mirakcProgramId: sub,
          name: '(番組名なし)',
          sharedWithProgramId: main,
        },
        {
          ...base,
          ...t(newMs),
          mirakcProgramId: sub,
          name: '(番組名なし)',
          sharedWithProgramId: main,
        },
      ]);
    expect(await fillSharedPrograms(world.db, new Date())).toBe(2);
    const rows = await world.db
      .select()
      .from(programs)
      .where(eq(programs.mirakcProgramId, sub))
      .orderBy(asc(programs.startAt));
    expect(rows.map((row) => row.name)).toEqual(['古い本編', '新しい本編']);
  });

  it('終わって24時間を過ぎた番組は見直さない', async () => {
    const main = broadcastId(10);
    const sub = NID * 10 ** 10 + 1041 * 10 ** 5 + 10;
    const startMs = Date.now() - 4 * DAY;
    const base = {
      channelId,
      eventId: 10,
      durationMs: 30 * 60_000,
      description: null,
      startAt: new Date(startMs),
      endAt: new Date(startMs + 30 * 60_000),
    };
    await world.db
      .insert(programs)
      .overridingSystemValue()
      .values([
        { ...base, mirakcProgramId: main, name: '古い本編' },
        { ...base, mirakcProgramId: sub, name: '(番組名なし)', sharedWithProgramId: main },
      ]);
    expect(await fillSharedPrograms(world.db, new Date())).toBe(0);
    const [row] = await world.db.select().from(programs).where(eq(programs.mirakcProgramId, sub));
    expect(row?.name).toBe('(番組名なし)');
  });
});
