import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  loadResponses,
  programMedia,
  programs,
  recommendationLogs,
  runMigrations,
  users,
  watchEvents,
} from '@mirune/shared/db';
import { listProgramPage } from './programs';
import { defaultProgramFilter } from './program-filter';
import { resumeSecOf } from './watch-resume';
import {
  getProgramWatch,
  getWatchProgressMap,
  getWatchState,
  saveWatchPosition,
  setWatched,
} from './watch-states';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';

/*
 * 続きから再生の位置の保存と読み出しを、本物のPostgresで確かめる：人ごとに分かれること、DR（放送画質）と変換済みで
 * 同じ位置になること、録画が分かれたときの位置、見終わったときの扱い、録画一覧の印。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let alice = 0;
let bob = 0;
let seq = 0;

const START = new Date('2026-11-07T12:00:00Z');
const MINUTE = 60_000;

async function addProgram(minutes = 30): Promise<number> {
  seq += 1;
  const id = 710_000_000_000 + seq;
  const [channel] = await db.select({ id: channels.id }).from(channels).limit(1);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId: channel?.id ?? 0,
      eventId: seq,
      startAt: START,
      endAt: new Date(START.getTime() + minutes * MINUTE),
      durationMs: minutes * MINUTE,
      name: `番組${seq}`,
    });
  return id;
}

async function addMedia(
  programId: number,
  kind: 'converted' | 'broadcast',
  recordId: number,
  over: Partial<typeof programMedia.$inferInsert> = {},
): Promise<number> {
  const [row] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId,
        kind,
        status: kind === 'converted' ? 'ready' : 'available',
        quality: kind === 'converted' ? 'standard' : null,
        path: kind === 'converted' ? `/srv/archive/${recordId}.mp4` : null,
        durationMs: 30 * MINUTE,
        mirakcRecorder: 'ch_x',
        mirakcRecordId: recordId,
        // 録画一覧に並ぶのは予約で録った番組と残した番組。ここでは予約の録画にして並べる
        origin: 'reservation',
        recordedFrom: START,
        ...over,
      }),
    )
    .returning({ id: programMedia.id });
  if (row === undefined) throw new Error('実体を作れなかった');
  return row.id;
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await db.insert(channels).values({
    networkId: 32736,
    serviceId: 1040,
    mirakcServiceId: 32736 * 100000 + 1040,
    name: 'テレビA',
    type: 'GR',
    channel: '27',
    transportGroup: 'GR27',
    sortOrder: 1,
  });
  const [a, b] = await db
    .insert(users)
    .values([
      { login: 'alice@example.com', displayName: 'Alice' },
      { login: 'bob@example.com', displayName: 'Bob' },
    ])
    .returning({ id: users.id });
  alice = a?.id ?? 0;
  bob = b?.id ?? 0;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('続きから再生の位置', () => {
  it('保存した位置を、同じ番組のDRと変換済みの両方で続きの位置として読める', async () => {
    const program = await addProgram();
    const dr = await addMedia(program, 'broadcast', 1);
    const converted = await addMedia(program, 'converted', 1);

    expect(await saveWatchPosition(db, alice, dr, 600)).toBe('saved');
    const stored = await getWatchState(db, alice, program);
    expect(stored).toEqual({ positionMs: 600_000, finished: false });
    const basis = { offsetMs: 0, totalSec: 1800, recording: false };
    expect(resumeSecOf(stored, basis)).toBe(600);

    // 変換済みで見て、位置を進める：同じ行が更新される
    expect(await saveWatchPosition(db, alice, converted, 900)).toBe('saved');
    expect(await getWatchState(db, alice, program)).toEqual({
      positionMs: 900_000,
      finished: false,
    });
  });

  it('人ごとに分かれる', async () => {
    const program = await addProgram();
    const media = await addMedia(program, 'converted', 2);
    await saveWatchPosition(db, alice, media, 300);
    await saveWatchPosition(db, bob, media, 1000);
    expect((await getWatchState(db, alice, program))?.positionMs).toBe(300_000);
    expect((await getWatchState(db, bob, program))?.positionMs).toBe(1_000_000);
  });

  it('終わり近くまで見たら、見終わった扱いで位置を消す。もう一度見始めると戻る', async () => {
    const program = await addProgram();
    const media = await addMedia(program, 'converted', 3);
    await saveWatchPosition(db, alice, media, 600);
    expect(await saveWatchPosition(db, alice, media, 1790)).toBe('finished');
    expect(await getWatchState(db, alice, program)).toEqual({ positionMs: 0, finished: true });
    expect(await saveWatchPosition(db, alice, media, 120)).toBe('saved');
    expect(await getWatchState(db, alice, program)).toEqual({
      positionMs: 120_000,
      finished: false,
    });
  });

  it('録画が分かれた番組：位置は放送の時間軸で持ち、別の録画では範囲の外になる', async () => {
    const program = await addProgram(60);
    // 録画Aは番組の先頭から11分、録画Bは13分後から47分
    const a = await addMedia(program, 'converted', 4, { durationMs: 11 * MINUTE });
    const b = await addMedia(program, 'converted', 5, {
      durationMs: 47 * MINUTE,
      recordedFrom: new Date(START.getTime() + 13 * MINUTE),
    });
    await saveWatchPosition(db, alice, b, 5 * 60);
    const stored = await getWatchState(db, alice, program);
    expect(stored?.positionMs).toBe(18 * MINUTE);
    expect(
      resumeSecOf(stored, { offsetMs: 13 * MINUTE, totalSec: 47 * 60, recording: false }),
    ).toBe(300);
    expect(resumeSecOf(stored, { offsetMs: 0, totalSec: 11 * 60, recording: false })).toBeNull();
    // Aで見ると、位置がAのものに置き換わる
    await saveWatchPosition(db, alice, a, 200);
    expect((await getWatchState(db, alice, program))?.positionMs).toBe(200_000);
  });

  it('録画が分かれた番組：最初の録画の終わりで見終わったことにならない。最後の録画の終わりで見終わる', async () => {
    const program = await addProgram(60);
    const a = await addMedia(program, 'converted', 21, { durationMs: 11 * MINUTE });
    const b = await addMedia(program, 'converted', 22, {
      durationMs: 47 * MINUTE,
      recordedFrom: new Date(START.getTime() + 13 * MINUTE),
    });
    // 最初の録画の最後まで見た：線の全長（60分）では途中なので、続きの位置として残る（録画ごとの長さでは見終わりになっていた）
    expect(await saveWatchPosition(db, alice, a, 11 * 60)).toBe('saved');
    expect(await getWatchState(db, alice, program)).toEqual({
      positionMs: 11 * MINUTE,
      finished: false,
    });
    // 2つ目の録画の終わり近く：線の全長の終わり近くなので、見終わった
    expect(await saveWatchPosition(db, alice, b, 47 * 60 - 10)).toBe('finished');
    expect(await getWatchState(db, alice, program)).toEqual({ positionMs: 0, finished: true });
  });

  it('録画が1つなら、これまでに保存した位置（番組の先頭からのミリ秒）がそのまま線の秒の続きになる', async () => {
    const program = await addProgram(60);
    // 番組の先頭から2分後に録画が始まった1つの録画。録画の秒 600 は放送の12分
    const only = await addMedia(program, 'converted', 23, {
      durationMs: 58 * MINUTE,
      recordedFrom: new Date(START.getTime() + 2 * MINUTE),
    });
    await saveWatchPosition(db, alice, only, 600);
    const stored = await getWatchState(db, alice, program);
    expect(stored?.positionMs).toBe(12 * MINUTE);
    // 線の頭は録画の頭（2分後）。線の秒は (12 − 2) × 60 = 600 で、録画の秒と同じ
    expect(resumeSecOf(stored, { offsetMs: 2 * MINUTE, totalSec: 58 * 60, recording: false })).toBe(
      600,
    );
  });

  it('録画中のDRは、終わり近くでも見終わった扱いにしない', async () => {
    const program = await addProgram();
    const dr = await addMedia(program, 'broadcast', 6, { status: 'recording', durationMs: null });
    expect(await saveWatchPosition(db, alice, dr, 1790)).toBe('saved');
    expect((await getWatchState(db, alice, program))?.finished).toBe(false);
  });

  it('消えた実体には保存しない', async () => {
    const program = await addProgram();
    const media = await addMedia(program, 'converted', 7, { deletedAt: new Date() });
    expect(await saveWatchPosition(db, alice, media, 100)).toBe('not_found');
    expect(await saveWatchPosition(db, alice, 999_999_999, 100)).toBe('not_found');
  });

  it('録画一覧と番組表の印：見ている途中は割合、見終わりは視聴済み、始めに近い・見ていないは出さない', async () => {
    const watching = await addProgram(30);
    const finished = await addProgram(30);
    const barely = await addProgram(30);
    const untouched = await addProgram(30);
    for (const [program, recordId] of [
      [watching, 11],
      [finished, 12],
      [barely, 13],
      [untouched, 14],
    ] as const) {
      await addMedia(program, 'converted', recordId);
    }
    const mediaOf = async (program: number) => {
      const [row] = await db
        .select({ id: programMedia.id })
        .from(programMedia)
        .where(eq(programMedia.programId, program));
      return row?.id ?? 0;
    };
    await saveWatchPosition(db, alice, await mediaOf(watching), 900);
    await saveWatchPosition(db, alice, await mediaOf(finished), 1790);
    await saveWatchPosition(db, alice, await mediaOf(barely), 5);

    const map = await getWatchProgressMap(
      db,
      alice,
      [watching, finished, barely, untouched].map((id) => ({ id, durationMs: 30 * MINUTE })),
    );
    expect(map.get(watching)).toEqual({ ratio: 0.5, finished: false });
    expect(map.get(finished)).toEqual({ ratio: 1, finished: true });
    expect(map.has(barely)).toBe(false);
    expect(map.has(untouched)).toBe(false);
    expect(
      (await getWatchProgressMap(db, bob, [{ id: watching, durationMs: 30 * MINUTE }])).size,
    ).toBe(0);

    expect(
      await getProgramWatch(db, alice, {
        id: watching,
        startAt: START,
        endAt: new Date(START.getTime() + 30 * MINUTE),
      }),
    ).toEqual({ ratio: 0.5, finished: false });

    // 録画一覧の項目に自分の分だけ付く
    const page = await listProgramPage(db, defaultProgramFilter(), alice);
    const byId = new Map(page.items.map((item) => [item.id, item]));
    expect(byId.get(watching)?.watch).toEqual({ ratio: 0.5, finished: false });
    expect(byId.get(finished)?.watch?.finished).toBe(true);
    expect(byId.get(untouched)?.watch).toBeNull();
    const forBob = await listProgramPage(db, defaultProgramFilter(), bob);
    const bobMarks = forBob.items.filter((item) =>
      [watching, finished, barely, untouched].includes(item.id),
    );
    expect(bobMarks).toHaveLength(4);
    expect(bobMarks.every((item) => item.watch === null)).toBe(true);
  });
});

describe('視聴済みにする・未視聴に戻す', () => {
  it('行がなくても視聴済みにでき、2回押しても同じ。人ごとに分かれる', async () => {
    const program = await addProgram();
    expect(await setWatched(db, alice, program, true)).toBe('ok');
    expect(await setWatched(db, alice, program, true)).toBe('ok');
    expect(await getWatchState(db, alice, program)).toEqual({ positionMs: 0, finished: true });
    expect(await getWatchState(db, bob, program)).toBeNull();
  });

  it('未視聴に戻すと印と続きの位置が消える。行がなくても2回押しても同じ', async () => {
    const program = await addProgram();
    const media = await addMedia(program, 'converted', 90);
    await saveWatchPosition(db, alice, media, 600);
    await setWatched(db, alice, program, false);
    await setWatched(db, alice, program, false);
    expect(await getWatchState(db, alice, program)).toEqual({ positionMs: 0, finished: false });
    await setWatched(db, alice, program, true);
    await setWatched(db, alice, program, false);
    expect(await getWatchState(db, alice, program)).toEqual({ positionMs: 0, finished: false });
  });

  it('番組がなければnot_found', async () => {
    expect(await setWatched(db, alice, 999_999_999_999, true)).toBe('not_found');
  });
});

describe('再生の記録（watch_events）', () => {
  const events = (userId: number, programId: number) =>
    db
      .select()
      .from(watchEvents)
      .where(and(eq(watchEvents.userId, userId), eq(watchEvents.programId, programId)));

  it('同じ再生の報せは1行にまとまり、見た長さが進んだぶん足される。続きの位置の動きは変わらない', async () => {
    const program = await addProgram();
    const dr = await addMedia(program, 'broadcast', 11);
    const play = { playId: '11111111-1111-4111-8111-111111111111', entry: 'guide' } as const;

    await saveWatchPosition(db, alice, dr, 60, play);
    await saveWatchPosition(db, alice, dr, 70, play);
    // 大きなシークは見た長さに数えない（上限30秒）
    await saveWatchPosition(db, alice, dr, 900, play);

    const rows = await events(alice, program);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entry: 'guide',
      ending: 'partial',
      lastPositionMs: 900_000,
      watchedMs: 40_000,
    });
    expect(await getWatchState(db, alice, program)).toEqual({
      positionMs: 900_000,
      finished: false,
    });
  });

  it('再生ごとに別の行。最後まで見たら完了で、そのあと戻っても完了のまま。報せがなければ記録しない', async () => {
    const program = await addProgram();
    const dr = await addMedia(program, 'broadcast', 12);
    await saveWatchPosition(db, alice, dr, 60);
    expect(await events(alice, program)).toHaveLength(0);

    const first = { playId: '22222222-2222-4222-8222-222222222222', entry: 'home' } as const;
    const second = { playId: '33333333-3333-4333-8333-333333333333', entry: 'next' } as const;
    await saveWatchPosition(db, alice, dr, 60, first);
    expect(await saveWatchPosition(db, alice, dr, 1790, first)).toBe('finished');
    await saveWatchPosition(db, alice, dr, 100, first);
    await saveWatchPosition(db, alice, dr, 100, second);

    const rows = await events(alice, program);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.entry === 'home')?.ending).toBe('completed');
    expect(rows.find((r) => r.entry === 'next')?.ending).toBe('partial');
  });

  it('「視聴済みにする」は終わり方marked_watchedの1行。未視聴に戻しても行は増えない', async () => {
    const program = await addProgram();
    await setWatched(db, alice, program, true);
    await setWatched(db, alice, program, false);
    const rows = await events(alice, program);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ending).toBe('marked_watched');
  });

  it('再生のあとに「視聴済みにする」を押した番組は、本編を最後まで視聴していれば手応え1.0。途中でやめたら0.7のまま', async () => {
    const [user] = await db
      .insert(users)
      .values({ login: 'carol@example.com', displayName: 'Carol' })
      .returning({ id: users.id });
    const carol = user?.id ?? 0;
    const ending = await addProgram();
    const middle = await addProgram();
    const later = await addProgram();
    const split = await addProgram();
    const played = new Date(Date.now() - 60 * MINUTE);
    // 2回に分けて視聴した：前半12分、続きから終わりの4.5分前まで
    await db.insert(watchEvents).values([
      {
        userId: carol,
        programId: split,
        entry: 'home',
        ending: 'partial',
        lastPositionMs: 12 * MINUTE,
        watchedMs: 11 * MINUTE,
        startedAt: new Date(Date.now() - 120 * MINUTE),
      },
      {
        userId: carol,
        programId: split,
        entry: 'home',
        ending: 'partial',
        lastPositionMs: 25.5 * MINUTE,
        watchedMs: 11 * MINUTE,
        startedAt: played,
      },
    ]);
    await setWatched(db, carol, split, true);
    // 終わりの番宣・CMの5分を残してやめた / 半分を過ぎた20分でやめた
    await db.insert(watchEvents).values([
      {
        userId: carol,
        programId: ending,
        entry: 'home',
        ending: 'partial',
        lastPositionMs: 25 * MINUTE,
        watchedMs: 24 * MINUTE,
        startedAt: played,
      },
      {
        userId: carol,
        programId: middle,
        entry: 'home',
        ending: 'partial',
        lastPositionMs: 20 * MINUTE,
        watchedMs: 19 * MINUTE,
        startedAt: played,
      },
    ]);
    await setWatched(db, carol, ending, true);
    await setWatched(db, carol, middle, true);
    // 押したあとに見返した再生は、本編の終わりまで進んでも数えない
    await setWatched(db, carol, later, true);
    await db.insert(watchEvents).values({
      userId: carol,
      programId: later,
      entry: 'home',
      ending: 'partial',
      lastPositionMs: 25 * MINUTE,
      watchedMs: 24 * MINUTE,
      startedAt: new Date(Date.now() + MINUTE),
    });

    const loaded = await loadResponses(db, carol, new Date(Date.now() + 2 * MINUTE));
    const value = (id: number) => loaded.responses.find((r) => r.programId === id)?.value;
    expect(value(ending)).toBe(1);
    expect(value(split)).toBe(1);
    expect(value(middle)).toBe(0.7);
    expect(value(later)).toBe(0.7);
  });

  it('おすすめから開いた再生は、その番組の最も新しい見せた記録を結ぶ。ほかの入口と、記録のない番組はNULL', async () => {
    const program = await addProgram();
    const dr = await addMedia(program, 'broadcast', 13);
    const log = (day: string) =>
      db
        .insert(recommendationLogs)
        .values({ userId: alice, programId: program, day, rank: 1, score: 1, reasonKind: 'genre' })
        .returning({ id: recommendationLogs.id });
    await log('2026-11-18');
    const [newest] = await log('2026-11-19');
    // ほかの人の記録は結ばない
    await db.insert(recommendationLogs).values({
      userId: bob,
      programId: program,
      day: '2026-11-20',
      rank: 1,
      score: 1,
      reasonKind: 'genre',
    });
    await saveWatchPosition(db, alice, dr, 60, {
      playId: '44444444-4444-4444-8444-444444444444',
      entry: 'recommend',
    });
    await saveWatchPosition(db, alice, dr, 60, {
      playId: '55555555-5555-4555-8555-555555555555',
      entry: 'guide',
    });
    const other = await addProgram();
    await saveWatchPosition(db, alice, await addMedia(other, 'broadcast', 14), 60, {
      playId: '66666666-6666-4666-8666-666666666666',
      entry: 'recommend',
    });
    const rows = await events(alice, program);
    expect(rows.find((r) => r.entry === 'recommend')?.recommendationLogId).toBe(newest?.id);
    expect(rows.find((r) => r.entry === 'guide')?.recommendationLogId).toBeNull();
    expect((await events(alice, other))[0]?.recommendationLogId).toBeNull();
  });
});
