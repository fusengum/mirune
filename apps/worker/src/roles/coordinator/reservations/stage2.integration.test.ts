import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cancelPendingByRule,
  channels,
  notifications,
  programs,
  reservationRules,
  reservations,
  series,
  storages,
  tunerHosts,
  tuners,
  users,
} from '@mirune/shared/db';
import { reserveContentPath, reserveRelPath } from '@mirune/shared/domain';
import { type MirakcProgram, createMirakcClient } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../../testing/mock-mirakc';
import { type World, startWorld } from '../../../testing/world';
import { expandReservationRules } from './rules';
import { sweepReserveFiles } from './sweep';
import { syncReservations } from './sync';

/*
 * 通常の予約録画（docs/design/reservation.md §12、§7.3）：
 *  開始に失敗した予約の録り直し、重なりの計算と「チューナー不足」の印と通知、毎回予約の規則（シリーズ・キーワード）の展開、
 *  予約で録ったDRの置き場の走査。モックのmirakc Bと本物のPostgres・Redisで確かめる。
 */

let world: World;
const mock = new MockMirakc();
let url: string;
let tbsId: number;
let seq = 0;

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
  await world.db.delete(tuners);
  await world.db.delete(tunerHosts);
  await world.db.delete(channels).where(inArray(channels.networkId, [TBS.networkId, 32740]));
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

async function addProgram(options: {
  startAt: Date;
  durationMs: number;
  channelId?: number;
  name?: string;
  seriesId?: number;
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
      name: options.name ?? `番組${n}`,
      ...(options.seriesId === undefined
        ? {}
        : { seriesId: options.seriesId, seriesBasis: 'eit_series' as const }),
    });
  mock.programs.set(TBS.mirakcServiceId, [
    ...(mock.programs.get(TBS.mirakcServiceId) ?? []),
    mirakcProgram(programId, options.startAt.getTime(), options.durationMs),
  ]);
  return programId;
}

async function addReservation(
  programId: number,
  over: Partial<typeof reservations.$inferInsert> = {},
) {
  const [program] = await world.db.select().from(programs).where(eq(programs.id, programId));
  if (program === undefined) throw new Error('番組がない');
  const [storage] = await world.db.select().from(storages).where(eq(storages.id, world.archiveId));
  if (storage === undefined) throw new Error('保存先がない');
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
      contentPath: reserveContentPath(
        world.archiveRoot,
        storage.path,
        reserveRelPath('TBS', program.startAt, programId),
      ),
      ...over,
    })
    .returning();
  if (row === undefined) throw new Error('予約を作れなかった');
  return row;
}

const reservationOf = async (id: number) =>
  (await world.db.select().from(reservations).where(eq(reservations.id, id)))[0];
const kinds = async () => (await world.db.select().from(notifications)).map((n) => n.kind).sort();

/** 予約・視聴用のチューナー。登録（createReservation）と重なりの計算に要る */
async function addReserveTuner(band: 'gr' | 'any') {
  let [host] = await world.db.select({ id: tunerHosts.id }).from(tunerHosts);
  if (host === undefined) {
    [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'local', kind: 'local', baseUrl: null })
      .returning({ id: tunerHosts.id });
  }
  await world.db.insert(tuners).values({
    hostId: host?.id ?? 0,
    name: `t${++seq}`,
    band,
    role: 'reserve',
    command: 'recpt1',
  });
}

async function writeRecording(contentPath: string, bytes: number): Promise<void> {
  const path = join(world.archiveRoot, contentPath);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, Buffer.alloc(bytes, 0x47));
}

describe('開始に失敗した予約の録り直し（決定5）', () => {
  it('放送中なら「今すぐ録る」で途中から録り、空きがなければ次の同期でやり直す', async () => {
    const programId = await addProgram({
      startAt: new Date(Date.now() - 5 * 60_000),
      durationMs: HOUR,
    });
    const reservation = await addReservation(programId);
    const d = deps();
    await syncReservations(d);
    mock.tunerUnavailable = true;
    mock.stopRecording(programId, {
      state: 'failed',
      reason: { type: 'start-recording-failed', message: 'Tuner unavailable' },
    });
    await syncReservations(d);
    // 失敗した予約は消して「今すぐ録る」を頼むが、まだ空きがない
    expect(mock.recordingRequests).toContain(`DELETE schedules ${programId}`);
    expect(mock.recordingRequests.filter((r) => r === `POST recorders ${programId}`)).toHaveLength(
      1,
    );
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'rescheduling',
      failedReason: 'start-recording-failed',
    });
    // 空きができた：次の同期で途中から録り始め、録画中になる
    mock.tunerUnavailable = false;
    await syncReservations(d);
    expect(mock.recordingSchedules.get(programId)?.state).toBe('recording');
    await syncReservations(d);
    expect(await reservationOf(reservation.id)).toMatchObject({ status: 'recording' });
    expect(await kinds()).toEqual([]);
  });

  it('放送が終わるまで空きがなければ、録画できなかったとして知らせる', async () => {
    const programId = await addProgram({
      startAt: new Date(Date.now() - 2 * 60_000),
      durationMs: 10 * 60_000,
    });
    const reservation = await addReservation(programId);
    const d = deps();
    await syncReservations(d);
    mock.tunerUnavailable = true;
    mock.stopRecording(programId, {
      state: 'failed',
      reason: { type: 'start-recording-failed' },
    });
    await syncReservations(d);
    expect((await reservationOf(reservation.id))?.status).toBe('rescheduling');
    // 番組が終わった（予約の終わりを過去にして次の同期）
    await world.db
      .update(reservations)
      .set({ endAt: new Date(Date.now() - 1000) })
      .where(eq(reservations.id, reservation.id));
    await syncReservations(d);
    expect(await reservationOf(reservation.id)).toMatchObject({
      status: 'failed',
      failedReason: 'start-recording-failed',
    });
    expect(await kinds()).toEqual(['reservation_failed']);
  });
});

describe('重なりの計算と「チューナー不足」（§5）', () => {
  it('同じ時間帯の予約が多ければ印と通知。取り消せば印が外れる', async () => {
    await addReserveTuner('gr');
    const start = new Date(Date.now() + 2 * HOUR);
    const [other] = await world.db
      .insert(channels)
      .values({
        networkId: 32740,
        serviceId: 1056,
        mirakcServiceId: 32740 * 100000 + 1056,
        name: 'ＦＵＪＩ',
        type: 'GR',
        channel: '21',
        transportGroup: 'GR21',
        timeshiftEnabled: false,
      })
      .returning({ id: channels.id });
    const p1 = await addProgram({ startAt: start, durationMs: HOUR });
    const p2 = await addProgram({ startAt: start, durationMs: HOUR, channelId: other?.id ?? 0 });
    const r1 = await addReservation(p1);
    const r2 = await addReservation(p2);
    const d = deps();
    await syncReservations(d);
    expect((await reservationOf(r1.id))?.conflict).toBe(false);
    expect((await reservationOf(r2.id))?.conflict).toBe(true);
    const [notice] = await world.db.select().from(notifications);
    expect(notice?.kind).toBe('reservation_conflict');
    expect(notice?.message).toContain('チューナーが足りません');
    // 片方を取り消すと、もう片方の印は外れる（通知はしない）
    await world.db
      .update(reservations)
      .set({ status: 'cancelled' })
      .where(eq(reservations.id, r1.id));
    await syncReservations(d);
    expect((await reservationOf(r2.id))?.conflict).toBe(false);
    expect(await kinds()).toEqual(['reservation_conflict']);
  });
});

describe('毎回予約の規則の展開（§4）', () => {
  it('シリーズの規則は15分より先の番組に予約を作り、規則より前の番組は対象外。もう一度展開しても増えない', async () => {
    await addReserveTuner('any');
    const d = deps();
    const [serie] = await world.db
      .insert(series)
      .values({ key: 'eit:9', name: '海辺の家', channelId: tbsId, basis: 'eit_series' })
      .returning({ id: series.id });
    const seriesId = serie?.id ?? 0;
    await addProgram({
      startAt: new Date(Date.now() + 5 * 60_000),
      durationMs: HOUR,
      seriesId,
      name: 'ドラマ「海辺の家」第1話',
    });
    const later = await addProgram({
      startAt: new Date(Date.now() + 3 * HOUR),
      durationMs: HOUR,
      seriesId,
      name: 'ドラマ「海辺の家」第2話',
    });
    const next = await addProgram({
      startAt: new Date(Date.now() + 27 * HOUR),
      durationMs: HOUR,
      seriesId,
      name: 'ドラマ「海辺の家」第3話',
    });
    const [maker] = await world.db
      .insert(users)
      .values({ login: 'viewer:maker', displayName: 'はるか' })
      .returning({ id: users.id });
    const [rule] = await world.db
      .insert(reservationRules)
      .values({ kind: 'series', seriesId, keepAfter: true, createdBy: maker?.id ?? null })
      .returning();
    let summary = await expandReservationRules(d);
    expect(summary.created).toBe(2);
    const made = await world.db
      .select()
      .from(reservations)
      .where(eq(reservations.ruleId, rule?.id ?? 0));
    expect(made.map((r) => r.programId).sort()).toEqual([later, next].sort());
    expect(made.every((r) => r.keepAfter && r.mode === 'tuner' && r.status === 'pending')).toBe(
      true,
    );
    // 毎回予約から展開した予約は、規則の作った人を引き継ぐ（録って残すときの持ち主になる）
    expect(made.every((r) => r.createdBy === maker?.id)).toBe(true);
    summary = await expandReservationRules(d);
    expect(summary.created).toBe(0);
  });

  it('キーワードの規則：全録の局の番組は全録から残す予約、ほかはチューナーで録る。規則を消すと未開始の予約が取り消される', async () => {
    await addReserveTuner('any');
    const d = deps();
    const ntv = await addProgram({
      startAt: new Date(Date.now() + 4 * HOUR),
      durationMs: HOUR,
      channelId: world.channelId,
      name: '鉄道紀行 北海道',
    });
    const tbs = await addProgram({
      startAt: new Date(Date.now() + 5 * HOUR),
      durationMs: HOUR,
      name: '鉄道の旅',
    });
    await addProgram({ startAt: new Date(Date.now() + 6 * HOUR), durationMs: HOUR, name: '料理' });
    const [kw] = await world.db
      .insert(reservationRules)
      .values({ kind: 'keyword', keyword: '鉄道' })
      .returning();
    const summary = await expandReservationRules(d);
    expect(summary.created).toBe(2);
    const byKw = await world.db
      .select()
      .from(reservations)
      .where(eq(reservations.ruleId, kw?.id ?? 0));
    expect(byKw.find((r) => r.programId === ntv)?.mode).toBe('timeshift');
    expect(byKw.find((r) => r.programId === tbs)?.mode).toBe('tuner');
    expect(await cancelPendingByRule(world.db, kw?.id ?? 0)).toBe(2);
  });

  it('イベント共有の番組（本チャンネルから写したもの）は、キーワードに当たっても予約しない', async () => {
    await addReserveTuner('any');
    const d = deps();
    const main = await addProgram({
      startAt: new Date(Date.now() + 4 * HOUR),
      durationMs: HOUR,
      name: '星空紀行',
    });
    const shared = await addProgram({
      startAt: new Date(Date.now() + 4 * HOUR),
      durationMs: HOUR,
      channelId: world.channelId,
      name: '星空紀行',
    });
    await world.db
      .update(programs)
      .set({ sharedWithProgramId: main })
      .where(eq(programs.id, shared));
    const [kw] = await world.db
      .insert(reservationRules)
      .values({ kind: 'keyword', keyword: '星空' })
      .returning();
    expect((await expandReservationRules(d)).created).toBe(1);
    const made = await world.db
      .select()
      .from(reservations)
      .where(eq(reservations.ruleId, kw?.id ?? 0));
    expect(made.map((r) => r.programId)).toEqual([main]);
  });
});

describe('置き場の走査（§7.3）', () => {
  it('予約の行があって実体のないファイルを取り込む。予約のないファイルは触らない。何度走査しても同じ', async () => {
    const programId = await addProgram({
      startAt: new Date(Date.now() - 2 * HOUR),
      durationMs: HOUR,
    });
    const reservation = await addReservation(programId, { status: 'finished', externalId: null });
    if (reservation.contentPath === null) throw new Error('録画先がない');
    await writeRecording(reservation.contentPath, 188 * 500);
    await writeRecording('server1/reserve/TBS/2026/11/999.ts', 188);
    const summary = await sweepReserveFiles(deps());
    expect(summary).toEqual({ files: 2, imported: 1, skipped: 1 });
    const done = await reservationOf(reservation.id);
    expect(done?.mediaId).not.toBeNull();
    expect(done?.status).toBe('finished');
    expect((await sweepReserveFiles(deps())).imported).toBe(0);
  });
});
