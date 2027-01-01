import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channelHealth,
  channels,
  configRevisions,
  jobs,
  keeps,
  loadResponses,
  notifications,
  programLikes,
  programMedia,
  programs,
  recommendationLogs,
  reservations,
  series,
  users,
  watchEvents,
  watchStates,
} from '@mirune/shared/db';
import { type World, startWorld } from '../../testing/world';
import { DAY_MS } from './deps';
import {
  HISTORY_RETENTION_DAYS,
  VANISHED_PROGRAM_GRACE_DAYS,
  VIEWING_LOG_RETENTION_DAYS,
  planPastPrograms,
  prunePastPrograms,
  pruneHistory,
  pruneViewingLogs,
  pruneVanishedPrograms,
  runHousekeeping,
} from './housekeeping';
import { runRetention } from './retention';
import { type MediaFixture, withRecording } from '@mirune/shared/testing';

/*
 * 古くなった番組と履歴の片づけ：
 *  - 番組情報から消えた、まだ始まっていない番組を消す（録画・予約・残す・続きの位置・ジョブが指すものは消さない）
 *  - ジョブ・通知・受信の記録・設定の版は、期限（90日）で消す
 */

let world: World;
let seq = 0;
const NOW = new Date('2026-11-12T03:00:00Z');
const at = (days: number) => new Date(NOW.getTime() + days * DAY_MS);

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(notifications);
  await world.db.delete(channelHealth);
  await world.db.delete(configRevisions);
});

const plentyOfSpace = () =>
  Promise.resolve({
    capacity: { freeBytes: 90 * 10 ** 9, totalBytes: 100 * 10 ** 9 },
    source: 'filesystem' as const,
  });

const deps = () => world.deps({ now: () => NOW });

/** 番組を作る。startDaysは今からの日数（負なら始まっている）、missingDaysは番組情報から消えてからの日数（0なら載っている） */
async function addProgram(startDays: number, missingDays: number, channelId = world.channelId) {
  seq += 1;
  const id = 800_000_000_000 + seq;
  const startAt = at(startDays);
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: seq,
      startAt,
      endAt: new Date(startAt.getTime() + 3_600_000),
      durationMs: 3_600_000,
      name: `番組${seq}`,
      missingSince: missingDays === 0 ? null : at(-missingDays),
    });
  return id;
}

const exists = async (id: number) =>
  (await world.db.select({ id: programs.id }).from(programs).where(eq(programs.id, id))).length > 0;

describe('番組情報から消えた番組', () => {
  it('始まっていなくて、消えてから猶予を過ぎた番組を消す。載っている番組・始まった番組は消さない', async () => {
    const stale = await addProgram(1, VANISHED_PROGRAM_GRACE_DAYS + 1);
    const fresh = await addProgram(1, 0);
    const started = await addProgram(-1, VANISHED_PROGRAM_GRACE_DAYS + 1);
    const justUnder = await addProgram(1, VANISHED_PROGRAM_GRACE_DAYS - 1);

    expect(await pruneVanishedPrograms(deps())).toBe(1);

    expect(await exists(stale)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(started)).toBe(true);
    expect(await exists(justUnder)).toBe(true);
  });

  it('録画・予約・残す・続きの位置・ジョブが指している番組は消さない', async () => {
    const [user] = await world.db
      .insert(users)
      .values({ login: 'household', displayName: '家族' })
      .returning();
    if (user === undefined) throw new Error('準備に失敗した');
    const old = VANISHED_PROGRAM_GRACE_DAYS + 5;
    await addProgram(1, 0);
    const withMedia = await addProgram(1, old);
    const withReservation = await addProgram(1, old);
    const withKeep = await addProgram(1, old);
    const withWatch = await addProgram(1, old);
    const withJob = await addProgram(1, old);
    const plain = await addProgram(1, old);
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId: withMedia,
        kind: 'broadcast',
        status: 'available',
        mirakcRecorder: 'ch_x',
        mirakcRecordId: 1,
      }),
    );
    await world.db.insert(reservations).values({
      programId: withReservation,
      channelId: world.channelId,
      mode: 'tuner',
      backend: 'mirakc',
      startAt: at(1),
      endAt: at(1.1),
    });
    await world.db.insert(keeps).values({ programId: withKeep });
    await world.db
      .insert(watchStates)
      .values({ programId: withWatch, userId: user.id, positionMs: 1000 });
    await world.db.insert(jobs).values({
      kind: 'convert',
      programId: withJob,
      queue: 'convert',
      bullmqJobId: 'x',
      state: 'queued',
    });

    expect(await pruneVanishedPrograms(deps())).toBe(1);

    for (const id of [withMedia, withReservation, withKeep, withWatch, withJob]) {
      expect(await exists(id)).toBe(true);
    }
    expect(await exists(plain)).toBe(false);
  });
});

describe('履歴の期限', () => {
  const old = at(-(HISTORY_RETENTION_DAYS + 1));
  const recent = at(-(HISTORY_RETENTION_DAYS - 1));

  it('ジョブは、終わったもので期限を過ぎたものだけ消す。待ち・実行中は古くても残す', async () => {
    const program = await addProgram(1, 0);
    const base = { kind: 'convert' as const, programId: program, queue: 'convert' };
    await world.db.insert(jobs).values([
      { ...base, bullmqJobId: 'a', state: 'completed', finishedAt: old },
      { ...base, bullmqJobId: 'b', state: 'failed', finishedAt: old },
      { ...base, bullmqJobId: 'c', state: 'completed', finishedAt: recent },
      { ...base, bullmqJobId: 'd', state: 'active', startedAt: old },
      { ...base, bullmqJobId: 'e', state: 'queued' },
    ]);

    const summary = await pruneHistory(deps());

    expect(summary.jobs).toBe(2);
    const left = (await world.db.select().from(jobs)).map((row) => row.bullmqJobId).sort();
    expect(left).toEqual(['c', 'd', 'e']);
  });

  it('通知と受信の記録は、期限を過ぎたものを消す', async () => {
    await world.db.insert(notifications).values([
      { kind: 'x', severity: 'info', message: '古い', dedupeKey: 'a', createdAt: old },
      { kind: 'x', severity: 'info', message: '新しい', dedupeKey: 'b', createdAt: recent },
    ]);
    await world.db.insert(channelHealth).values([
      { channelId: world.channelId, at: old, source: 'probe' },
      { channelId: world.channelId, at: recent, source: 'probe' },
    ]);

    const summary = await pruneHistory(deps());

    expect(summary).toMatchObject({ notifications: 1, channelHealth: 1 });
    expect((await world.db.select().from(notifications))[0]?.message).toBe('新しい');
    expect(await world.db.select().from(channelHealth)).toHaveLength(1);
  });

  it('設定の版は、今の版と反映待ちを残して、古い履歴を消す', async () => {
    const row = (status: 'pending' | 'applied' | 'failed' | 'superseded', createdAt: Date) => ({
      target: 'mirakc_a' as const,
      yaml: status,
      hash: `${status}${createdAt.getTime()}`,
      applyMode: 'now' as const,
      status,
      createdAt,
    });
    await world.db
      .insert(configRevisions)
      .values([
        row('superseded', at(-200)),
        row('failed', at(-150)),
        row('applied', at(-120)),
        row('applied', at(-100)),
        row('pending', at(-95)),
      ]);
    // 別の対象（mirakc B）の、ただ1つの古い反映済みの版
    await world.db.insert(configRevisions).values({
      target: 'mirakc_b',
      yaml: 'b',
      hash: 'b',
      applyMode: 'now',
      status: 'applied',
      createdAt: at(-300),
    });

    const summary = await pruneHistory(deps());

    // 消えるのは、superseded・failed・古い反映済み（-120）。-100の反映済み（直近の反映済み）と反映待ちは残る
    expect(summary.configRevisions).toBe(3);
    const left = await world.db.select().from(configRevisions);
    expect(left.map((r) => `${r.target}:${r.status}`).sort()).toEqual([
      'mirakc_a:applied',
      'mirakc_a:pending',
      'mirakc_b:applied',
    ]);
  });
});

describe('維持の時刻', () => {
  it('runHousekeepingは両方を行い、runRetentionのmaintenanceから呼ばれる', async () => {
    const stale = await addProgram(1, VANISHED_PROGRAM_GRACE_DAYS + 1);
    await addProgram(1, 0);
    await world.db.insert(notifications).values({
      kind: 'x',
      severity: 'info',
      message: '古い',
      dedupeKey: 'a',
      createdAt: at(-(HISTORY_RETENTION_DAYS + 1)),
    });
    await runHousekeeping(deps());
    expect(await exists(stale)).toBe(false);
    expect(await world.db.select().from(notifications)).toHaveLength(0);

    const stale2 = await addProgram(1, VANISHED_PROGRAM_GRACE_DAYS + 1);
    await runRetention(deps(), 'maintenance', {
      measure: plentyOfSpace,
    });
    expect(await exists(stale2)).toBe(false);

    // 空き容量の確認（capacity）では行わない
    const stale3 = await addProgram(1, VANISHED_PROGRAM_GRACE_DAYS + 1);
    await runRetention(deps(), 'capacity', {
      measure: plentyOfSpace,
    });
    expect(await exists(stale3)).toBe(true);
  });
});

describe('再生の記録とおすすめに出した記録', () => {
  it('1年より古いものを消し、新しいものは残す。維持の片づけからも消える', async () => {
    const [user] = await world.db
      .insert(users)
      .values({ login: 'household', displayName: '家族' })
      .returning();
    if (user === undefined) throw new Error('準備に失敗した');
    const program = await addProgram(-1, 0);
    const old = at(-(VIEWING_LOG_RETENTION_DAYS + 1));
    const recent = at(-(VIEWING_LOG_RETENTION_DAYS - 1));
    await world.db.insert(watchEvents).values([
      { userId: user.id, programId: program, entry: 'home', ending: 'partial', startedAt: old },
      {
        userId: user.id,
        programId: program,
        entry: 'home',
        ending: 'completed',
        startedAt: recent,
      },
    ]);
    const log = (createdAt: Date, rank: number) => ({
      userId: user.id,
      programId: program,
      day: createdAt.toISOString().slice(0, 10),
      rank,
      score: 1,
      reasonKind: 'genre',
      createdAt,
    });
    await world.db.insert(recommendationLogs).values([log(old, 1), log(recent, 2)]);

    expect(await pruneViewingLogs(deps())).toEqual({ watchEvents: 1, recommendationLogs: 1 });
    expect(await world.db.select().from(watchEvents)).toHaveLength(1);
    expect(await world.db.select().from(recommendationLogs)).toHaveLength(1);

    await world.db.insert(watchEvents).values({
      userId: user.id,
      programId: program,
      entry: 'home',
      ending: 'partial',
      startedAt: old,
    });
    await runHousekeeping(deps());
    expect(await world.db.select().from(watchEvents)).toHaveLength(1);
  });
});

/*
 * 放送が済んだ番組の行の片づけ：
 *  - 全録している局は、その局の全録の範囲（いちばん古い録画の放送日）の中を、録画がなくても残す。範囲の外は消す
 *  - 全録していない局は、放送日が過去になった番組を消す（今日の分は残す）
 *  - 録画・予約・残す・ジョブが指す番組は消さない。再生の記録とスキの行は残り、特徴を写している
 */
describe('放送が済んだ番組の片づけ', () => {
  const HOUR = 3_600_000;
  /** 今（日本時間2026-11-12 12:00）の何時間前か */
  const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
  let other: number;

  let serviceSeq = 2000;
  async function addChannel(name: string): Promise<number> {
    serviceSeq += 1;
    const serviceId = serviceSeq;
    const [channel] = await world.db
      .insert(channels)
      .values({
        networkId: 32738,
        serviceId,
        mirakcServiceId: 32738 * 100000 + serviceId,
        name,
        type: 'GR',
        channel: String(serviceId),
        transportGroup: `GR${serviceId}`,
        timeshiftEnabled: false,
      })
      .returning();
    if (channel === undefined) throw new Error('準備に失敗した');
    return channel.id;
  }

  beforeEach(async () => {
    other = await addChannel('予約だけの局');
  });

  /** 終わった番組を作る（開始はagoHours時間前、1時間番組） */
  async function addPast(
    channelId: number,
    agoHours: number,
    over: Partial<typeof programs.$inferInsert> = {},
  ) {
    seq += 1;
    const id = 810_000_000_000 + seq;
    const startAt = ago(agoHours);
    await world.db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id,
        mirakcProgramId: id,
        channelId,
        eventId: seq,
        startAt,
        endAt: new Date(startAt.getTime() + HOUR),
        durationMs: HOUR,
        name: `過去の番組${seq}`,
        ...over,
      });
    return id;
  }

  async function addMedia(
    programId: number,
    kind: 'broadcast' | 'converted',
    status: (typeof programMedia.$inferInsert)['status'],
    over: Partial<MediaFixture> = {},
  ) {
    seq += 1;
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId,
        kind,
        status,
        mirakcRecorder: `ch_${seq}`,
        mirakcRecordId: seq,
        ...over,
      }),
    );
  }

  const addUser = async () => {
    const [user] = await world.db
      .insert(users)
      .values({ login: 'household', displayName: '家族' })
      .returning();
    if (user === undefined) throw new Error('準備に失敗した');
    return user;
  };

  const prune = () => prunePastPrograms(deps(), { pauseMs: 0 });

  it('全録していない局は、放送日が過去になった番組を消し、今日の番組は残す', async () => {
    // 今は日本時間の11/12 12:00。放送日の始まりは11/12 05:00（7時間前）
    const today = await addPast(other, 3);
    const justAfterStart = await addPast(other, 6.5);
    const yesterday = await addPast(other, 30);
    const lastNight = await addPast(other, 10);

    const result = await prune();

    expect(result.programs).toBe(2);
    expect(await exists(today)).toBe(true);
    expect(await exists(justAfterStart)).toBe(true);
    expect(await exists(yesterday)).toBe(false);
    expect(await exists(lastNight)).toBe(false);
  });

  it('まだ終わっていない番組は、始まりが前の放送日でも消さない', async () => {
    const running = await addPast(other, 8, {
      endAt: new Date(NOW.getTime() + HOUR),
      durationMs: 9 * HOUR,
    });
    expect((await prune()).programs).toBe(0);
    expect(await exists(running)).toBe(true);
  });

  it('録画・予約・残す・ジョブが指す番組は、全録していない局でも消さない', async () => {
    await addUser();
    const withMedia = await addPast(other, 50);
    const withReservation = await addPast(other, 50);
    const withKeep = await addPast(other, 50);
    const withJob = await addPast(other, 50);
    const plain = await addPast(other, 50);
    await addMedia(withMedia, 'broadcast', 'recorded', { deletedAt: ago(1) });
    await world.db.insert(reservations).values({
      programId: withReservation,
      channelId: other,
      mode: 'tuner',
      backend: 'mirakc',
      status: 'cancelled',
      startAt: ago(50),
      endAt: ago(49),
    });
    await world.db.insert(keeps).values({ programId: withKeep });
    await world.db.insert(jobs).values({
      kind: 'convert',
      programId: withJob,
      queue: 'convert',
      bullmqJobId: 'j',
      state: 'completed',
    });

    expect((await prune()).programs).toBe(1);

    for (const id of [withMedia, withReservation, withKeep, withJob]) {
      expect(await exists(id)).toBe(true);
    }
    expect(await exists(plain)).toBe(false);
  });

  it('全録している局は、いちばん古い録画の放送日の中なら、録画がなくても残す。範囲の外は消す', async () => {
    // いちばん古い録画：5日前の12:00（日本時間11/7 12:00）。範囲は放送日11/7の05:00（11/6 20:00Z）から
    const hoursBefore = (iso: string) => (NOW.getTime() - Date.parse(iso)) / HOUR;
    const recorded = await addPast(world.channelId, 24 * 5);
    await addMedia(recorded, 'broadcast', 'available');
    const inRangeGap = await addPast(world.channelId, 24 * 3);
    // 11/7 05:30（範囲の中）と11/7 04:00（前の放送日。範囲の外）
    const firstDay = await addPast(world.channelId, hoursBefore('2026-11-06T20:30:00Z'));
    const lastDay = await addPast(world.channelId, hoursBefore('2026-11-06T19:00:00Z'));
    const wayBack = await addPast(world.channelId, 24 * 20);

    expect(await planPastPrograms(deps())).toEqual({
      outsideRange: 2,
      pastDay: 0,
      watchStates: 0,
    });
    expect((await prune()).programs).toBe(2);

    expect(await exists(recorded)).toBe(true);
    expect(await exists(inRangeGap)).toBe(true);
    expect(await exists(firstDay)).toBe(true);
    expect(await exists(lastDay)).toBe(false);
    expect(await exists(wayBack)).toBe(false);
  });

  it('範囲の端は、残した番組・消えた実体・予約で録った録画では決めない', async () => {
    await addUser();
    const recorded = await addPast(world.channelId, 24 * 2);
    await addMedia(recorded, 'converted', 'ready', { path: 'a.mp4' });
    const kept = await addPast(world.channelId, 24 * 40);
    await addMedia(kept, 'broadcast', 'available');
    await world.db.insert(keeps).values({ programId: kept });
    const goneMedia = await addPast(world.channelId, 24 * 30);
    await addMedia(goneMedia, 'converted', 'expired', { deletedAt: ago(1) });
    const reserved = await addPast(world.channelId, 24 * 20);
    await addMedia(reserved, 'broadcast', 'recorded', {
      origin: 'reservation',
      mirakcRecorder: null,
      mirakcRecordId: null,
    });
    const gap = await addPast(world.channelId, 24 * 10);
    const inRange = await addPast(world.channelId, 24 * 1);

    await prune();

    expect(await exists(gap)).toBe(false);
    expect(await exists(inRange)).toBe(true);
    for (const id of [recorded, kept, goneMedia, reserved]) expect(await exists(id)).toBe(true);
  });

  it('録画が1つもない全録の局は、範囲がないので今日の番組だけを残す', async () => {
    const today = await addPast(world.channelId, 2);
    const yesterday = await addPast(world.channelId, 24);
    await prune();
    expect(await exists(today)).toBe(true);
    expect(await exists(yesterday)).toBe(false);
  });

  it('全録から外した局は、リングに放送画質が残っている間は範囲を持つ。変換版だけなら持たない', async () => {
    const detachedRecorded = await addPast(other, 24 * 4);
    await addMedia(detachedRecorded, 'broadcast', 'detached');
    const inRange = await addPast(other, 24 * 2);
    const outOfRange = await addPast(other, 24 * 9);
    await prune();
    expect(await exists(inRange)).toBe(true);
    expect(await exists(outOfRange)).toBe(false);

    const convertedOnly = await addChannel('変換版だけの局');
    const withConverted = await addPast(convertedOnly, 24 * 4);
    await addMedia(withConverted, 'converted', 'ready', { path: 'b.mp4' });
    const noMedia = await addPast(convertedOnly, 24 * 2);
    await prune();
    expect(await exists(withConverted)).toBe(true);
    expect(await exists(noMedia)).toBe(false);
  });

  it('1回の上限まで消し、続きは次の回に回す。数えるだけのplanは何も消さない', async () => {
    for (let i = 0; i < 5; i += 1) await addPast(other, 24 * 3 + i);
    expect(await planPastPrograms(deps())).toEqual({
      outsideRange: 0,
      pastDay: 5,
      watchStates: 0,
    });
    expect((await prunePastPrograms(deps(), { pauseMs: 0, runLimit: 3 })).programs).toBe(3);
    expect((await planPastPrograms(deps())).pastDay).toBe(2);
    expect((await prunePastPrograms(deps(), { pauseMs: 0, runLimit: 3 })).programs).toBe(2);
    expect((await planPastPrograms(deps())).pastDay).toBe(0);
  });

  it('録画がなくなった番組の続きの位置を消す。再生できる実体がある番組は残す', async () => {
    const user = await addUser();
    const gone = await addPast(world.channelId, 2);
    await addMedia(gone, 'converted', 'expired', { deletedAt: ago(1) });
    const alive = await addPast(world.channelId, 2);
    await addMedia(alive, 'converted', 'ready', { path: 'c.mp4' });
    await world.db.insert(watchStates).values([
      { userId: user.id, programId: gone, positionMs: 1000 },
      { userId: user.id, programId: alive, positionMs: 1000 },
    ]);

    expect((await planPastPrograms(deps())).watchStates).toBe(1);
    expect((await prune()).watchStates).toBe(1);

    const left = await world.db.select().from(watchStates);
    expect(left.map((row) => row.programId)).toEqual([alive]);
    expect(await exists(gone)).toBe(true);
  });

  it('番組の行が消えても、再生の記録とスキは残り、写した特徴でおすすめの手応えが付く', async () => {
    const user = await addUser();
    const [show] = await world.db
      .insert(series)
      .values({ key: 'eit:7001', name: 'ドラマ', channelId: other, basis: 'eit_series' })
      .returning();
    if (show === undefined) throw new Error('準備に失敗した');
    const watched = await addPast(other, 24 * 3, {
      seriesId: show.id,
      extended: [{ heading: '出演者', body: 'あおい　そら' }],
      genres: [{ lv1: 3, lv2: 0 }],
    });
    const liked = await addPast(other, 24 * 4, { seriesId: show.id });
    await world.db.insert(watchEvents).values({
      userId: user.id,
      programId: watched,
      entry: 'home',
      ending: 'completed',
      watchedMs: HOUR,
      startedAt: ago(24 * 3),
    });
    await world.db
      .insert(programLikes)
      .values({ userId: user.id, programId: liked, createdAt: ago(24 * 3) });
    await world.db
      .insert(watchStates)
      .values({ userId: user.id, programId: watched, positionMs: 5 });

    // 挿入のトリガーが、その時点の番組の特徴を写している
    const [event] = await world.db.select().from(watchEvents);
    expect(event?.programSnapshot).toMatchObject({
      seriesId: show.id,
      channelId: other,
      durationMs: HOUR,
    });

    expect((await prune()).programs).toBe(2);
    expect(await exists(watched)).toBe(false);
    expect(await world.db.select().from(watchEvents)).toHaveLength(1);
    expect(await world.db.select().from(programLikes)).toHaveLength(1);
    expect(await world.db.select().from(watchStates)).toHaveLength(0);

    const loaded = await loadResponses(world.db, user.id, NOW);
    expect(loaded.responses.map((r) => [r.unitKey, r.liked === true, r.play])).toEqual(
      expect.arrayContaining([[`series:${show.id}`, false, true]]),
    );
    // 同じ番組（シリーズ）の手応えは、再生とスキのうち強いほうが1つの単位になる
    expect(loaded.responses.every((r) => r.unitKey === `series:${show.id}`)).toBe(true);
    expect(loaded.watchedProgramIds.has(watched)).toBe(true);
    // 番組の行が消えたあとも、写した特徴から好みの元の番組になる（最後まで再生した番組とスキした番組）
    const flags = (id: number) => {
      const v = loaded.views.find((x) => x.programId === id);
      return [v?.watched, v?.liked];
    };
    expect(flags(watched)).toEqual([true, false]);
    expect(flags(liked)).toEqual([false, true]);
    expect(loaded.views.find((v) => v.programId === watched)?.features.extended).toEqual([
      { heading: '出演者', body: 'あおい　そら' },
    ]);
  });

  it('runHousekeepingから呼ばれる', async () => {
    const old = await addPast(other, 24 * 3);
    await runHousekeeping(deps());
    expect(await exists(old)).toBe(false);
  });
});
