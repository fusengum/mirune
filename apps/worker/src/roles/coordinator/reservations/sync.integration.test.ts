import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, asc, eq, getTableColumns } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  keepOwners,
  keeps,
  notifications,
  programMedia,
  programs,
  recordings,
  reservations,
  storages,
  tunerHosts,
  tuners,
  users,
} from '@mirune/shared/db';
import { reserveContentPath, reserveRelPath } from '@mirune/shared/domain';
import { type MirakcProgram, createMirakcClient } from '@mirune/shared/mirakc';
import { convertPayloadSchema, jobIds } from '@mirune/shared/queue';
import { MockMirakc } from '../../../testing/mock-mirakc';
import { type World, startWorld } from '../../../testing/world';
import { isSelfRecording, selfRecordTuning, stopSelfRecording } from './self-record';
import { syncReservations } from './sync';
import { sweepReserveFiles } from './sweep';
import { withRecording } from '@mirune/shared/testing';

/*
 * 通常の予約録画の突き合わせ（docs/design/reservation.md §12）：
 *  登録 → started → stopped（finished）→ DRの取り込み（recorded）→ 変換（元はファイル）の積み込み、を
 *  モックのmirakc B（recording APIとSSE）と本物のPostgres・Redisで確かめる。失敗・取り消し・全録の局の予約も。
 */

let world: World;
const mock = new MockMirakc();
let url: string;
let tbsId: number;
let seq = 0;

/** 全録していない局（予約・視聴用チューナーで録る）。mirakcのサービスID = 32739 × 100000 + 1048 */
const TBS = { networkId: 32739, serviceId: 1048, mirakcServiceId: 32739 * 100000 + 1048 };
const HOUR = 3_600_000;

beforeAll(async () => {
  world = await startWorld();
  url = await mock.start();
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  mock.reset();
  await world.db.delete(channels).where(eq(channels.networkId, TBS.networkId));
  const [tbs] = await world.db
    .insert(channels)
    .values({
      ...TBS,
      name: 'ＴＢＳ',
      type: 'GR',
      channel: '22',
      transportGroup: 'GR22',
      timeshiftEnabled: false,
    })
    .returning();
  if (tbs === undefined) throw new Error('準備に失敗した');
  tbsId = tbs.id;
});

afterEach(async () => {
  await stopSelfRecording();
  selfRecordTuning.followIntervalMs = 30_000;
});

const deps = () => world.deps({ clientB: createMirakcClient({ baseUrl: url, timeoutMs: 5_000 }) });

function mirakcProgram(id: number, startAt: number, duration: number): MirakcProgram {
  return {
    id,
    eventId: id % 100_000,
    serviceId: TBS.serviceId,
    networkId: TBS.networkId,
    startAt,
    duration,
    name: `番組${id % 100_000}`,
  };
}

/** 番組の行と、Bの番組情報（knownなら）を作る */
async function addProgram(options: {
  startAt: Date;
  durationMs: number;
  known?: boolean;
  channelId?: number;
}) {
  const n = ++seq;
  const programId = TBS.networkId * 1e10 + TBS.serviceId * 1e5 + n;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: options.channelId ?? tbsId,
      eventId: n,
      startAt: options.startAt,
      endAt: new Date(options.startAt.getTime() + options.durationMs),
      durationMs: options.durationMs,
      name: `番組${n}`,
    });
  if (options.known !== false) {
    mock.programs.set(TBS.mirakcServiceId, [
      ...(mock.programs.get(TBS.mirakcServiceId) ?? []),
      mirakcProgram(programId, options.startAt.getTime(), options.durationMs),
    ]);
  }
  return programId;
}

/** webが作るのと同じ形の予約（pending）。録画先はworldのarchiveの保存先 */
async function addReservation(
  programId: number,
  over: Partial<typeof reservations.$inferInsert> = {},
) {
  const [program] = await world.db.select().from(programs).where(eq(programs.id, programId));
  if (program === undefined) throw new Error('番組がない');
  const [storage] = await world.db.select().from(storages).where(eq(storages.id, world.archiveId));
  if (storage === undefined) throw new Error('保存先がない');
  const contentPath = reserveContentPath(
    world.archiveRoot,
    storage.path,
    reserveRelPath('TBS', program.startAt, programId),
  );
  const [row] = await world.db
    .insert(reservations)
    .values({
      programId,
      channelId: program.channelId,
      mode: 'tuner',
      backend: 'mirakc',
      status: 'pending',
      startAt: program.startAt,
      endAt: program.endAt,
      storageId: world.archiveId,
      contentPath,
      ...over,
    })
    .returning();
  if (row === undefined) throw new Error('予約を作れなかった');
  return row;
}

const reservationOf = async (id: number) =>
  (await world.db.select().from(reservations).where(eq(reservations.id, id)))[0];
/** 番組のDR（放送画質）の実体の状態（削除済みを除く） */
const mediaStatusesOf = async (programId: number): Promise<string[]> =>
  (
    await world.db
      .select({ status: programMedia.status })
      .from(programMedia)
      .where(and(eq(programMedia.programId, programId), eq(programMedia.kind, 'broadcast')))
      .orderBy(asc(programMedia.id))
  ).map((m) => m.status);
const kinds = async () => (await world.db.select().from(notifications)).map((n) => n.kind).sort();

async function writeRecording(contentPath: string, bytes: number): Promise<string> {
  const path = join(world.archiveRoot, contentPath);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, Buffer.alloc(bytes, 0x47));
  return path;
}

/** 番組（既定は20分前に始まった1時間）を録り始めた予約（Bに登録し、recordingにしたところ） */
async function recordingReservation(options: { startedMinAgo?: number; durationMs?: number } = {}) {
  const start = new Date(Date.now() - (options.startedMinAgo ?? 20) * 60_000);
  const programId = await addProgram({ startAt: start, durationMs: options.durationMs ?? HOUR });
  const reservation = await addReservation(programId);
  const d = deps();
  await syncReservations(d);
  mock.startRecording(programId, start.getTime() - 15_000);
  await syncReservations(d);
  if (reservation.contentPath === null) throw new Error('録画先がない');
  return { start, programId, reservation, contentPath: reservation.contentPath, d };
}

describe('syncReservations（録画の仕組みがmirakc Bのとき）', () => {
  it('登録 → 録画中 → 完了で、DRを取り込み、変換（元はファイル）を積む', async () => {
    // 40分前に始まり10分前に終わった30分の番組（録画の結果が番組の全体になる）
    const start = new Date(Date.now() - 40 * 60_000);
    const programId = await addProgram({ startAt: start, durationMs: 30 * 60_000 });
    const reservation = await addReservation(programId);
    const d = deps();

    // 1登録：Bに予約が入り、タグでMiruneの予約と結びつく
    let summary = await syncReservations(d);
    expect(summary.registered).toBe(1);
    const schedule = mock.recordingSchedules.get(programId);
    expect(schedule?.tags).toEqual(['mirune', `mirune:${reservation.id}`]);
    expect(schedule?.options.priority).toBe(1);
    expect(schedule?.options.contentPath).toBe(reservation.contentPath);
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'scheduled',
      externalId: String(programId),
    });
    // 何度呼んでも同じ（二重に登録しない）
    summary = await syncReservations(d);
    expect(summary.registered).toBe(0);
    expect(mock.recordingRequests.filter((r) => r.startsWith('POST'))).toHaveLength(1);

    // 2開始：録画中になり、始まった時刻を持つ
    const startedAt = start.getTime() - 15_000;
    mock.startRecording(programId, startedAt);
    summary = await syncReservations(d);
    expect(summary.recording).toBe(1);
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'recording',
      recordingStartedAt: new Date(startedAt),
    });

    // 録画中は、始めから再生するための行（recording_file）ができ、予約に結ばれる（docs/design/reservation.md §16.2）
    const recordingRow = await reservationOf(reservation.id);
    const openId = recordingRow?.mediaId;
    expect(openId).not.toBeNull();
    const [open] = await world.db
      .select()
      .from(programMedia)
      .where(eq(programMedia.id, openId ?? -1));
    expect(open).toMatchObject({
      kind: 'broadcast',
      status: 'recording_file',
      storageId: world.archiveId,
      path: join(world.archiveRoot, reservation.contentPath ?? ''),
      recordedFrom: start,
      sizeBytes: null,
      durationMs: null,
      expiresAt: null,
    });
    // 何度呼んでも行は増えない
    await syncReservations(d);
    expect(await mediaStatusesOf(programId)).toEqual(['recording_file']);

    // 3終了：ファイルがあるので取り込む。録画中の行がそのまま録画済みになる（番号が変わらない）
    if (reservation.contentPath === null) throw new Error('録画先がない');
    const path = await writeRecording(reservation.contentPath, 188 * 1000);
    mock.stopRecording(programId, { state: 'finished' });
    summary = await syncReservations(d);
    expect(summary.imported).toBe(1);
    const done = await reservationOf(reservation.id);
    expect(done?.status).toBe('finished');
    expect(done?.mediaId).toBe(openId);

    const [dr] = await world.db
      .select({
        ...getTableColumns(programMedia),
        origin: recordings.origin,
        reservationId: recordings.reservationId,
        mirakcRecorder: recordings.mirakcRecorder,
        mirakcRecordId: recordings.mirakcRecordId,
      })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(eq(programMedia.kind, 'broadcast'), eq(recordings.reservationId, reservation.id)));
    expect(dr).toMatchObject({
      status: 'recorded',
      origin: 'reservation',
      path,
      sizeBytes: 188 * 1000,
      storageId: world.archiveId,
      mirakcRecorder: null,
      mirakcRecordId: null,
    });
    // 録画の仕組みは番組の開始の15秒前に始めるので、記録の始まりは番組の開始にそろう。終わりは番組の終わり
    expect(dr?.recordedFrom).toEqual(start);
    expect(dr?.expiresAt).not.toBeNull();
    // 予約で録ったDRの、ストーリーボードを作るジョブが積まれる（docs/design/storyboard.md §3）
    const storyboard = await world.queues.storyboard.getJob(jobIds.storyboard(dr?.id ?? -1));
    expect(storyboard?.data).toEqual({ mediaId: dr?.id, kind: 'broadcast', path });
    // 録画の1回分（recordings）が作られ、DRが結ばれている（docs/design/program-identity.md §4）
    expect(dr?.recordingId).not.toBeNull();
    const [recording] = await world.db
      .select()
      .from(recordings)
      .where(eq(recordings.id, dr?.recordingId ?? -1));
    expect(recording).toMatchObject({
      programId,
      origin: 'reservation',
      reservationId: reservation.id,
      mirakcRecorder: null,
      mirakcRecordId: null,
      recordedFrom: start,
    });
    const [storage] = await world.db
      .select()
      .from(storages)
      .where(eq(storages.id, world.archiveId));
    expect(storage?.usedBytes).toBe(188 * 1000);

    // 4変換：元がファイルのペイロードで積まれる
    const [converted] = await world.db
      .select({
        ...getTableColumns(programMedia),
        origin: recordings.origin,
        reservationId: recordings.reservationId,
        mirakcRecorder: recordings.mirakcRecorder,
        mirakcRecordId: recordings.mirakcRecordId,
      })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(eq(programMedia.kind, 'converted'), eq(recordings.reservationId, reservation.id)));
    expect(converted).toMatchObject({ status: 'queued', origin: 'reservation' });
    if (converted === undefined) throw new Error('変換の行がない');
    // 変換済みはDRと同じ録画に結ばれる
    expect(converted.recordingId).toBe(dr?.recordingId);
    const job =
      (await world.queues.convert.getJob(jobIds.convert(converted.id))) ??
      (await world.queues.convertUrgent.getJob(jobIds.convert(converted.id)));
    expect(job).toBeDefined();
    const payload = convertPayloadSchema.parse(job?.data);
    expect(payload.recorder).toBeUndefined();
    expect(payload.source).toEqual({
      kind: 'file',
      storageId: world.archiveId,
      storagePath: world.storageDir,
      relPath: reserveRelPath('TBS', start, programId),
      expectedSizeBytes: 188 * 1000,
    });
    expect(payload.targetRelPath).toMatch(new RegExp(`/${programId}-r${reservation.id}\\.ts$`));

    // もう一度呼んでも、取り込みも変換も増えない
    summary = await syncReservations(d);
    expect(summary.imported).toBe(0);
    const convertedRows = await world.db
      .select({ id: programMedia.id })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(eq(programMedia.kind, 'converted'), eq(recordings.reservationId, reservation.id)));
    expect(convertedRows).toHaveLength(1);
  });

  it('BのEPGにない番組は登録待ちになり、番組情報が来たら登録する', async () => {
    const start = new Date(Date.now() + 2 * HOUR);
    const programId = await addProgram({
      startAt: start,
      durationMs: HOUR,
      known: false,
    });
    const reservation = await addReservation(programId);
    const d = deps();
    expect((await syncReservations(d)).waitingEpg).toBe(1);
    expect((await reservationOf(reservation.id))?.status).toBe('waiting_epg');
    // 2時間先なので、まだ知らせない
    expect(await kinds()).toEqual([]);
    // 自分では録らず、開始の間際の突き合わせを積んでおく
    expect(mock.serviceStreamRequests).toEqual([]);
    const nearStart = await world.queues.reservation.getJob(
      jobIds.reservationNearStart(reservation.id, start.getTime() - 60_000 + 1_000),
    );
    expect(nearStart?.opts.delay).toBeGreaterThan(2 * HOUR - 70_000);
    expect(nearStart?.opts.delay).toBeLessThan(2 * HOUR - 50_000);

    // 開始が遅れたら、間際の突き合わせも新しい時刻に積む（前の合図が残っていても弾かれない）
    const later = new Date(start.getTime() + 30 * 60_000);
    await world.db
      .update(programs)
      .set({ startAt: later, endAt: new Date(later.getTime() + HOUR) })
      .where(eq(programs.id, programId));
    expect((await syncReservations(d)).waitingEpg).toBe(1);
    const moved = await world.queues.reservation.getJob(
      jobIds.reservationNearStart(reservation.id, later.getTime() - 60_000 + 1_000),
    );
    expect(moved?.opts.delay).toBeGreaterThan(2.5 * HOUR - 70_000);

    mock.programs.set(TBS.mirakcServiceId, [mirakcProgram(programId, Date.now() + 2 * HOUR, HOUR)]);
    expect((await syncReservations(d)).registered).toBe(1);
    expect((await reservationOf(reservation.id))?.status).toBe('scheduled');
  });

  it('予約・視聴用のチューナーが0台になると登録待ちに戻り、録画されないことを知らせる。チューナーを戻すと登録する', async () => {
    await world.db.delete(tuners);
    await world.db.delete(tunerHosts);
    const start = Date.now() + 5 * 60_000;
    const programId = await addProgram({ startAt: new Date(start), durationMs: HOUR });
    const reservation = await addReservation(programId);
    const d = deps();
    await syncReservations(d);
    expect((await reservationOf(reservation.id))?.status).toBe('scheduled');

    // Bが局のない設定で起動し直すと、番組も登録済みの予約もなくなる
    mock.programs.clear();
    mock.recordingSchedules.clear();
    expect((await syncReservations(d)).waitingEpg).toBe(1);
    expect((await reservationOf(reservation.id))?.status).toBe('waiting_epg');
    const [notice] = await world.db.select().from(notifications);
    expect(notice?.kind).toBe('reservation_not_registered');
    expect(notice?.message).toContain('予約・視聴用のチューナーがありません');
    expect(notice?.message).not.toContain('時刻どおりに録画を開始します');

    mock.programs.set(TBS.mirakcServiceId, [mirakcProgram(programId, start, HOUR)]);
    expect((await syncReservations(d)).registered).toBe(1);
    expect((await reservationOf(reservation.id))?.status).toBe('scheduled');
  });

  it('受信できるチューナーがあれば、登録待ちの知らせは時刻どおりに録画を開始すると伝える', async () => {
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'local', kind: 'local' })
      .returning();
    if (host === undefined) throw new Error('準備に失敗した');
    try {
      await world.db
        .insert(tuners)
        .values({ hostId: host.id, name: 't1', band: 'gr', role: 'reserve', command: 'x' });
      const programId = await addProgram({
        startAt: new Date(Date.now() + 5 * 60_000),
        durationMs: HOUR,
        known: false,
      });
      await addReservation(programId);
      await syncReservations(deps());
      const [notice] = await world.db.select().from(notifications);
      expect(notice?.message).toContain('時刻どおりに録画を開始します');
    } finally {
      await world.db.delete(tuners);
      await world.db.delete(tunerHosts);
    }
  });

  it('開始の間際にBのEPGにない番組は自分で録り、録っている間はBに登録せず、取り込みと変換に乗る', async () => {
    // 10秒前に始まり、7秒後に終わる番組（終わりの3秒後に受信を止める。5秒より短い記録は変換しない）
    const start = new Date(Date.now() - 10_000);
    const programId = await addProgram({ startAt: start, durationMs: 17_000, known: false });
    const reservation = await addReservation(programId, { priority: 2 });
    const body = Buffer.alloc(188 * 100, 0x47);
    mock.serviceStreams.set(TBS.mirakcServiceId, { hang: true, body });
    const d = deps();

    expect((await syncReservations(d)).recording).toBe(1);
    await expect
      .poll(async () => (await reservationOf(reservation.id))?.status, { timeout: 5_000 })
      .toBe('recording');
    // Bの局の受信を、予約の優先度で受ける
    expect(mock.serviceStreamRequests).toEqual([`${TBS.mirakcServiceId}?decode=1 priority=2`]);
    expect((await reservationOf(reservation.id))?.recordingStartedAt).not.toBeNull();

    // 録っている間にBの番組情報に現れても、Bには登録しない（二重に録らない）
    mock.programs.set(TBS.mirakcServiceId, [mirakcProgram(programId, start.getTime(), 17_000)]);
    const again = await syncReservations(d);
    expect(again).toMatchObject({ registered: 0, recording: 0, imported: 0, failed: 0 });
    expect(mock.recordingSchedules.size).toBe(0);
    expect(mock.serviceStreamRequests).toHaveLength(1);

    // 番組の終わりで止め、今の取り込みに渡す
    await expect
      .poll(async () => (await reservationOf(reservation.id))?.status, { timeout: 20_000 })
      .toBe('finished');
    // 取り込みのあとの変換の積み込みまで終わるのを待つ
    await expect.poll(() => isSelfRecording(reservation.id), { timeout: 5_000 }).toBe(false);
    const [dr] = await world.db
      .select({ ...getTableColumns(programMedia), origin: recordings.origin })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(eq(programMedia.kind, 'broadcast'), eq(recordings.reservationId, reservation.id)));
    expect(dr).toMatchObject({
      status: 'recorded',
      origin: 'reservation',
      sizeBytes: body.length,
      isPartial: false,
    });
    const [converted] = await world.db
      .select({ id: programMedia.id, status: programMedia.status })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(eq(programMedia.kind, 'converted'), eq(recordings.reservationId, reservation.id)));
    expect(converted?.status).toBe('queued');
    const job =
      (await world.queues.convert.getJob(jobIds.convert(converted?.id ?? -1))) ??
      (await world.queues.convertUrgent.getJob(jobIds.convert(converted?.id ?? -1)));
    expect(convertPayloadSchema.parse(job?.data).source).toMatchObject({
      kind: 'file',
      relPath: reserveRelPath('TBS', start, programId),
      expectedSizeBytes: body.length,
    });
    // 終わったあとの突き合わせでも、Bに登録しない
    await syncReservations(d);
    expect(mock.recordingSchedules.size).toBe(0);
  }, 30_000);

  it('自分で録り始められなければ次の突き合わせでやり直し、取り消すと受信を止めて録れた分を残す', async () => {
    const start = new Date(Date.now() - 10_000);
    const programId = await addProgram({ startAt: start, durationMs: HOUR, known: false });
    const reservation = await addReservation(programId);
    // チューナーを取れない
    mock.serviceStreams.set(TBS.mirakcServiceId, { status: 503 });
    const d = deps();
    await syncReservations(d);
    await expect
      .poll(async () => (await reservationOf(reservation.id))?.status, { timeout: 5_000 })
      .toBe('rescheduling');
    await expect.poll(() => isSelfRecording(reservation.id)).toBe(false);
    expect(await reservationOf(reservation.id)).toMatchObject({
      failedReason: 'start-recording-failed',
      mediaId: null,
    });

    // 空きができた：次の突き合わせで録り始める
    mock.serviceStreams.set(TBS.mirakcServiceId, {
      hang: true,
      body: Buffer.alloc(188 * 10, 0x47),
    });
    await syncReservations(d);
    await expect
      .poll(async () => (await reservationOf(reservation.id))?.status, { timeout: 5_000 })
      .toBe('recording');

    // 取り消し：受信を止め、録れた分は取り込む
    await world.db
      .update(reservations)
      .set({ status: 'cancelled' })
      .where(eq(reservations.id, reservation.id));
    const summary = await syncReservations(d);
    expect(summary).toMatchObject({ cancelled: 1, imported: 1 });
    expect(isSelfRecording(reservation.id)).toBe(false);
    const cancelled = await reservationOf(reservation.id);
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.mediaId).not.toBeNull();
    expect(cancelled?.externalId).toBeNull();
  }, 30_000);

  it('録画の開始で行ができ、1バイトも録れなければ行を消して予約の結びつきを外す', async () => {
    // 40分前に始まった30分の番組：もう放送は終わっていて、続きは録らない
    const { programId, reservation, d } = await recordingReservation({
      startedMinAgo: 40,
      durationMs: 30 * 60_000,
    });
    expect(await mediaStatusesOf(programId)).toEqual(['recording_file']);
    // 配備のときに録画中だった予約など、行がない録画中の予約には、同期が同じ行を作り直す
    await world.db
      .update(reservations)
      .set({ mediaId: null })
      .where(eq(reservations.id, reservation.id));
    await world.db.delete(programMedia).where(eq(programMedia.programId, programId));
    await syncReservations(d);
    expect(await mediaStatusesOf(programId)).toEqual(['recording_file']);

    // ファイルがないまま終わる：失敗にして、行は残さない
    mock.stopRecording(programId, { state: 'finished' });
    await syncReservations(d);
    expect(await reservationOf(reservation.id)).toMatchObject({ status: 'failed', mediaId: null });
    expect(await mediaStatusesOf(programId)).toEqual([]);
  });

  it('予約が終わったのに録画中の行が残っていたら、走査が録画済みにする（ファイルがなければ消す）', async () => {
    const ended = { startedMinAgo: 40, durationMs: 30 * 60_000 };
    const { programId, reservation, contentPath, d } = await recordingReservation(ended);
    const openId = (await reservationOf(reservation.id))?.mediaId;
    // 同期が取り込まないまま、予約の状態だけが終わった（配備のあとなど）
    await world.db
      .update(reservations)
      .set({ status: 'finished' })
      .where(eq(reservations.id, reservation.id));
    await writeRecording(contentPath, 188 * 200);
    await sweepReserveFiles(d);
    expect(await mediaStatusesOf(programId)).toEqual(['recorded']);
    expect((await reservationOf(reservation.id))?.mediaId).toBe(openId);

    // ファイルがなければ、行を消す
    const second = await recordingReservation(ended);
    await world.db
      .update(reservations)
      .set({ status: 'failed' })
      .where(eq(reservations.id, second.reservation.id));
    await sweepReserveFiles(second.d);
    expect(await mediaStatusesOf(second.programId)).toEqual([]);
    expect((await reservationOf(second.reservation.id))?.mediaId).toBeNull();
  });

  it('開始の失敗（チューナーを取れなかった）は失敗にして知らせる。ファイルがなければDRは作らない', async () => {
    const programId = await addProgram({ startAt: new Date(Date.now() + HOUR), durationMs: HOUR });
    const reservation = await addReservation(programId);
    const d = deps();
    await syncReservations(d);
    mock.stopRecording(programId, {
      state: 'failed',
      reason: { type: 'start-recording-failed', message: 'Tuner unavailable' },
    });
    const summary = await syncReservations(d);
    expect(summary.failed).toBe(1);
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'failed',
      failedReason: 'start-recording-failed',
      mediaId: null,
    });
    const [notice] = await world.db.select().from(notifications);
    expect(notice?.kind).toBe('reservation_failed');
    expect(notice?.message).toContain('チューナーを使用できなかったためです');
    // 同じ予約の通知は1回
    await syncReservations(d);
    expect(await kinds()).toEqual(['reservation_failed']);
  });

  it('途中で切れた録画（finishedでも短い）は途中までとして取り込み、短ければ知らせる', async () => {
    const start = new Date(Date.now() - 50 * 60_000);
    const programId = await addProgram({ startAt: start, durationMs: HOUR });
    // Bだけが知っている短縮（番組は40分で終わった）：放送中ではないので、続きは録らない
    mock.programs.set(TBS.mirakcServiceId, [
      mirakcProgram(programId, start.getTime(), 40 * 60_000),
    ]);
    const reservation = await addReservation(programId);
    const d = deps();
    await syncReservations(d);
    mock.startRecording(programId, start.getTime() - 15_000);
    await syncReservations(d);
    if (reservation.contentPath === null) throw new Error('録画先がない');
    await writeRecording(reservation.contentPath, 188 * 10);
    // 録画の仕組みは、チューナーを奪われて途中で止まってもfinishedにする（docs/design/reservation.md §13.1の2）
    mock.stopRecording(programId, { state: 'finished' });
    await syncReservations(d);
    const done = await reservationOf(reservation.id);
    expect(done?.status).toBe('finished');
    const [dr] = await world.db
      .select({
        ...getTableColumns(programMedia),
        origin: recordings.origin,
        reservationId: recordings.reservationId,
        mirakcRecorder: recordings.mirakcRecorder,
        mirakcRecordId: recordings.mirakcRecordId,
      })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(eq(programMedia.kind, 'broadcast'), eq(recordings.reservationId, reservation.id)));
    expect(dr?.isPartial).toBe(true);
    // 録れた長さは50分弱（番組60分の90%未満）なので「途中まで」を知らせる
    expect(await kinds()).toEqual(['reservation_partial']);
  });

  it('取り消した予約は録画の仕組みから消す（録画中なら先に止める）', async () => {
    const programId = await addProgram({ startAt: new Date(Date.now() + HOUR), durationMs: HOUR });
    const reservation = await addReservation(programId);
    const d = deps();
    await syncReservations(d);
    await world.db
      .update(reservations)
      .set({ status: 'cancelled' })
      .where(eq(reservations.id, reservation.id));
    const summary = await syncReservations(d);
    expect(summary.cancelled).toBe(1);
    expect(mock.recordingSchedules.has(programId)).toBe(false);
    expect(mock.recordingRequests).toContain(`DELETE schedules ${programId}`);
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'cancelled',
      externalId: null,
    });

    // 録画中の取り消し：止める → 次の回で消して、録れた分を取り込む
    const programId2 = await addProgram({
      startAt: new Date(Date.now() - 10 * 60_000),
      durationMs: HOUR,
    });
    const r2 = await addReservation(programId2);
    await syncReservations(d);
    mock.startRecording(programId2, Date.now() - 10 * 60_000);
    await syncReservations(d);
    await world.db
      .update(reservations)
      .set({ status: 'cancelled' })
      .where(eq(reservations.id, r2.id));
    await syncReservations(d);
    expect(mock.recordingRequests).toContain(`DELETE recorders ${programId2}`);
    expect(mock.recordingSchedules.has(programId2)).toBe(true); // まだ消していない
    if (r2.contentPath === null) throw new Error('録画先がない');
    await writeRecording(r2.contentPath, 188 * 100);
    mock.stopRecording(programId2, { state: 'finished' });
    await syncReservations(d);
    expect(mock.recordingSchedules.has(programId2)).toBe(false);
    const cancelled = await reservationOf(r2.id);
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.mediaId).not.toBeNull();
    expect(cancelled?.externalId).toBeNull();
  });

  it('録画の仕組みの再起動で途切れた予約（recordingのままrecorderがない）は、消して結果を決める', async () => {
    // 放送はもう終わっている（放送中なら続きを録る。下の「続きを録る」の試験）
    const programId = await addProgram({
      startAt: new Date(Date.now() - 70 * 60_000),
      durationMs: HOUR,
    });
    const reservation = await addReservation(programId);
    const d = deps();
    await syncReservations(d);
    mock.startRecording(programId, Date.now() - 70 * 60_000);
    await syncReservations(d);
    // 再起動：recorderだけが消える
    mock.recordingRecorders = [];
    await syncReservations(d);
    expect(mock.recordingSchedules.has(programId)).toBe(false);
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'failed',
      failedReason: 'interrupted',
    });
    expect(await kinds()).toEqual(['reservation_failed']);
  });

  it('全録している局の予約は、放送が終わったら残す。記録がなければ全録の停止として失敗にする', async () => {
    const ended = new Date(Date.now() - 20 * 60_000);
    const kept = await addProgram({
      startAt: new Date(ended.getTime() - HOUR),
      durationMs: HOUR,
      known: false,
      channelId: world.channelId,
    });
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId: kept,
        kind: 'broadcast',
        status: 'available',
        mirakcRecorder: 'ch_3273801040',
        mirakcRecordId: 1_790_000_100,
        recordedFrom: new Date(ended.getTime() - HOUR),
        recordedTo: ended,
        sizeBytes: 1000,
        durationMs: HOUR,
      }),
    );
    const [maker] = await world.db
      .insert(users)
      .values({ login: 'viewer:maker', displayName: 'はるか' })
      .returning({ id: users.id });
    const keptReservation = await addReservation(kept, {
      mode: 'timeshift',
      backend: 'none',
      status: 'scheduled',
      storageId: null,
      contentPath: null,
      createdBy: maker?.id ?? null,
    });
    const missing = await addProgram({
      startAt: new Date(ended.getTime() - HOUR),
      durationMs: HOUR,
      known: false,
      channelId: world.channelId,
    });
    const missingReservation = await addReservation(missing, {
      mode: 'timeshift',
      backend: 'none',
      status: 'scheduled',
      storageId: null,
      contentPath: null,
    });

    await syncReservations(deps());
    expect(await reservationOf(keptReservation.id)).toMatchObject({ status: 'finished' });
    const [keep] = await world.db.select().from(keeps).where(eq(keeps.programId, kept));
    expect(keep).toBeDefined();
    // DRはリングにあるので、コピーの状態は待ち（残した番組と同じ流れに乗る）
    expect(keep?.broadcastCopy).toBe('pending');
    // 持ち主は予約を作った人（docs/design/users.md §8）
    expect(
      (await world.db.select().from(keepOwners).where(eq(keepOwners.programId, kept))).map(
        (row) => row.userId,
      ),
    ).toEqual([maker?.id]);
    expect(await reservationOf(missingReservation.id)).toMatchObject({
      status: 'failed',
      failedReason: 'timeshift-down',
    });
    expect(await kinds()).toEqual(['reservation_failed']);
  });

  it('Bが応えないときは何もせず、次の回に任せる', async () => {
    const programId = await addProgram({ startAt: new Date(Date.now() + HOUR), durationMs: HOUR });
    const reservation = await addReservation(programId);
    mock.apiDown = true;
    const summary = await syncReservations(deps());
    expect(summary.backendDown).toBe(true);
    expect((await reservationOf(reservation.id))?.status).toBe('pending');
  });
});

describe('時刻の追従（自分で録る予約・登録待ちの予約）', () => {
  it('登録待ちの予約は、番組情報の時刻の変更を写す', async () => {
    const start = new Date(Date.now() + 2 * HOUR);
    const programId = await addProgram({ startAt: start, durationMs: HOUR, known: false });
    const reservation = await addReservation(programId);
    const d = deps();
    await syncReservations(d);
    const shorter = new Date(start.getTime() + 40 * 60_000);
    await world.db
      .update(programs)
      .set({ endAt: shorter, durationMs: 40 * 60_000 })
      .where(eq(programs.id, programId));
    await syncReservations(d);
    expect((await reservationOf(reservation.id))?.endAt).toEqual(shorter);
  });

  it('自分で録っている予約は、番組の終わりが早まると受信を早く止める', async () => {
    selfRecordTuning.followIntervalMs = 200;
    const start = new Date(Date.now() - 10_000);
    const programId = await addProgram({ startAt: start, durationMs: HOUR, known: false });
    const reservation = await addReservation(programId);
    mock.serviceStreams.set(TBS.mirakcServiceId, {
      hang: true,
      body: Buffer.alloc(188 * 100, 0x47),
    });
    const d = deps();
    await syncReservations(d);
    await expect
      .poll(async () => (await reservationOf(reservation.id))?.status, { timeout: 5_000 })
      .toBe('recording');
    // 番組が（あと2秒で終わるように）短縮された。1時間待たずに止まる
    const shorter = new Date(Date.now() + 2_000);
    await world.db
      .update(programs)
      .set({ endAt: shorter, durationMs: shorter.getTime() - start.getTime() })
      .where(eq(programs.id, programId));
    await expect
      .poll(async () => (await reservationOf(reservation.id))?.status, { timeout: 15_000 })
      .toBe('finished');
    expect((await reservationOf(reservation.id))?.endAt).toEqual(shorter);
  }, 30_000);
});

describe('途切れた録画の続きを録る（docs/design/reservation.md §3.2の7）', () => {
  const continuationsOf = async (id: number) =>
    world.db
      .select()
      .from(reservations)
      .where(eq(reservations.continuesId, id))
      .orderBy(asc(reservations.id));

  it('放送中にrecorderが消え、録れた分がなければ、同じ予約で録り直す', async () => {
    const { programId, reservation, d } = await recordingReservation();
    mock.recordingRecorders = [];
    await syncReservations(d);
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'rescheduling',
      failedReason: 'start-recording-failed',
      mediaId: null,
    });
    expect(await continuationsOf(reservation.id)).toEqual([]);
    expect(await kinds()).toEqual([]);
    // 次の突き合わせで「今すぐ録る」が通り、録画中に戻る
    await syncReservations(d);
    expect(mock.recordingRequests).toContain(`POST recorders ${programId}`);
    // 受け付けたあとにチューナーを取れず失敗しても見直せるよう、30秒後の突き合わせの合図を積んでいる
    const delayed = await world.queues.reservation.getJobs(['delayed']);
    expect(
      delayed.some((j) => j.id?.startsWith(`reservation-resume-${reservation.id}-`) === true),
    ).toBe(true);
    await syncReservations(d);
    expect((await reservationOf(reservation.id))?.status).toBe('recording');
  });

  it('録れた分があれば前半を取り込んで通知せず、続きを別の録画として録り、鎖の最後に1件だけ知らせる', async () => {
    const { start, programId, reservation, contentPath, d } = await recordingReservation();
    await writeRecording(contentPath, 188 * 100);
    mock.recordingRecorders = [];
    await syncReservations(d);

    const head = await reservationOf(reservation.id);
    expect(head).toMatchObject({ status: 'failed', failedReason: 'interrupted' });
    expect(head?.mediaId).not.toBeNull();
    const [next, ...others] = await continuationsOf(reservation.id);
    expect(others).toEqual([]);
    if (next === undefined) throw new Error('続きの予約がない');
    expect(next).toMatchObject({
      status: 'rescheduling',
      failedReason: 'start-recording-failed',
      programId,
      mediaId: null,
    });
    expect(next.contentPath).toBe(contentPath.replace(/\.ts$/, `-c${next.id}.ts`));
    // 前半は取り込み済み。通知はまだ出さない
    const [firstHalf] = await world.db
      .select({ id: programMedia.id })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId))
      .where(and(eq(programMedia.kind, 'broadcast'), eq(recordings.reservationId, reservation.id)));
    expect(firstHalf).toBeDefined();
    expect(await kinds()).toEqual([]);

    // 続き：放送の残りは30秒だけ（Bの番組情報の短縮）。録り直しが通り、また途切れる
    mock.programs.set(TBS.mirakcServiceId, [
      mirakcProgram(programId, start.getTime(), 20 * 60_000 + 30_000),
    ]);
    await syncReservations(d);
    await syncReservations(d);
    expect((await reservationOf(next.id))?.status).toBe('recording');
    // 前半は録画済み、続きは録画中の行（同じ番組に並ぶ。docs/design/reservation.md §16.2）
    expect(await mediaStatusesOf(programId)).toEqual(['recorded', 'recording_file']);
    await writeRecording(next.contentPath ?? '', 188 * 50);
    mock.recordingRecorders = [];
    await syncReservations(d);
    expect(await reservationOf(next.id)).toMatchObject({
      status: 'failed',
      failedReason: 'interrupted',
    });
    expect(await continuationsOf(next.id)).toEqual([]);
    // 通知は鎖で1件（続きが録れたとき）
    const notices = await world.db.select().from(notifications);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.severity).toBe('info');
    expect(notices[0]?.message).toContain('続きは録画しましたが、途切れた間（約');
    await syncReservations(d);
    expect(await world.db.select().from(notifications)).toHaveLength(1);
  });

  it('放送中のfinished（チューナーを奪われた）も途切れと見て、Bの予約を消して続きを録る', async () => {
    const { programId, reservation, contentPath, d } = await recordingReservation();
    await writeRecording(contentPath, 188 * 100);
    mock.stopRecording(programId, { state: 'finished' });
    await syncReservations(d);
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'failed',
      failedReason: 'interrupted',
    });
    expect(await continuationsOf(reservation.id)).toHaveLength(1);
    expect(mock.recordingRequests).toContain(`DELETE schedules ${programId}`);
    expect(await kinds()).toEqual([]);
  });

  it('残りが1分未満なら続きを録らず、結果を知らせる', async () => {
    const start = new Date(Date.now() - 10 * 60_000);
    const programId = await addProgram({ startAt: start, durationMs: 10 * 60_000 + 30_000 });
    const reservation = await addReservation(programId);
    const d = deps();
    await syncReservations(d);
    mock.startRecording(programId, start.getTime() - 15_000);
    await syncReservations(d);
    if (reservation.contentPath === null) throw new Error('録画先がない');
    await writeRecording(reservation.contentPath, 188 * 100);
    mock.recordingRecorders = [];
    await syncReservations(d);
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'failed',
      failedReason: 'interrupted',
    });
    expect(await continuationsOf(reservation.id)).toEqual([]);
    expect(await kinds()).toEqual(['reservation_failed']);
  });

  it('自分で録っている受信が切れたら続きを録り、続きは5回まで。最後に1件だけ知らせる', async () => {
    const start = new Date(Date.now() - 10_000);
    const programId = await addProgram({ startAt: start, durationMs: HOUR, known: false });
    await addReservation(programId);
    // 受信は少し流れて閉じる（相手が閉じた＝途切れ）
    mock.serviceStreams.set(TBS.mirakcServiceId, { body: Buffer.alloc(188 * 100, 0x47) });
    const d = deps();
    const rowsOfProgram = () =>
      world.db
        .select()
        .from(reservations)
        .where(eq(reservations.programId, programId))
        .orderBy(asc(reservations.id));
    for (let i = 0; i < 60; i++) {
      await syncReservations(d);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const rows = await rowsOfProgram();
      if (rows.length === 6 && rows.every((r) => r.status === 'failed')) break;
    }
    const rows = await rowsOfProgram();
    // 元の1つと、続き5つ
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.status === 'failed' && r.mediaId !== null)).toBe(true);
    expect(rows.slice(1).map((r, i) => r.continuesId === rows[i]?.id)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    // 状態を書いたあとに通知を出すので、少し待つ
    await expect.poll(async () => (await world.db.select().from(notifications)).length).toBe(1);
    const notices = await world.db.select().from(notifications);
    expect(notices[0]?.message).toContain('続きは録画しました');
  }, 60_000);

  it('続きも録れなかったときは、続きを録画できなかったエラーを1件だけ出す', async () => {
    const { reservation, contentPath, d } = await recordingReservation();
    await writeRecording(contentPath, 188 * 100);
    mock.recordingRecorders = [];
    await syncReservations(d);
    const [next] = await continuationsOf(reservation.id);
    if (next === undefined) throw new Error('続きの予約がない');
    // 空きがないまま放送が終わった：続きの予約を、終わった放送の予約にする
    mock.tunerUnavailable = true;
    await world.db
      .update(reservations)
      .set({ startAt: new Date(Date.now() - 3_600_000), endAt: new Date(Date.now() - 1_000) })
      .where(eq(reservations.id, next.id));
    await syncReservations(d);
    expect(await reservationOf(next.id)).toMatchObject({
      status: 'failed',
      failedReason: 'start-recording-failed',
    });
    const notices = await world.db.select().from(notifications);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: 'reservation_failed', severity: 'error' });
    expect(notices[0]?.message).toContain('続きを録画できませんでした');
  });
});
