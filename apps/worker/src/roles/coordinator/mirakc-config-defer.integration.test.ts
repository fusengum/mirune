import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { configRevisions, programs, reservations, writeSetting } from '@mirune/shared/db';
import { createMirakcClient } from '@mirune/shared/mirakc';
import { jobIds } from '@mirune/shared/queue';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { DAY_MS } from './deps';
import { DEFER_LEAD_MS, applyRevision } from './mirakc-config';

/*
 * 予約・視聴用（B）の設定の反映は、予約録画が動いている間は延ばす（docs/design/reservation.md §6.3）。
 * Aの反映は予約録画に関係しないので延ばさない。
 */

let world: World;
let mock: MockMirakc;
let mockUrl: string;
let stateDir: string;
let bDir: string;
let seq = 0;

const NOW = new Date('2026-11-12T09:00:00Z'); // 日本時間 18:00
const minutes = (n: number) => new Date(NOW.getTime() + n * 60_000);
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

beforeAll(async () => {
  world = await startWorld();
  mock = new MockMirakc();
  mockUrl = await mock.start();
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(configRevisions);
  mock.reset();
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-state-'));
  bDir = join(stateDir, 'b');
  await mkdir(bDir);
  await writeSetting(world.db, 'maintenance.time', '04:00');
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

/** 固定の日時から、実際の経過に合わせて進む時計（反映の待ちの上限が過ぎるように） */
const clockFromNow = () => {
  const started = Date.now();
  return () => new Date(NOW.getTime() + (Date.now() - started));
};

const deps = () =>
  world.deps({
    now: clockFromNow(),
    client: createMirakcClient({ baseUrl: mockUrl }),
    clientB: createMirakcClient({ baseUrl: mockUrl }),
    mirakcStateDir: stateDir,
    mirakcBStateDir: bDir,
  });

async function insertB(target: 'mirakc_a' | 'mirakc_b' = 'mirakc_b') {
  const [row] = await world.db
    .insert(configRevisions)
    .values({
      target,
      yaml: 'server:\n  addrs:\n    - http: 0.0.0.0:40773\n',
      ringPlan: null,
      hash: 'x',
      applyMode: 'maintenance',
      scheduledAt: NOW,
      status: 'pending',
    })
    .returning({ id: configRevisions.id });
  if (row === undefined) throw new Error('版を作れなかった');
  return row.id;
}

async function addReservation(
  status: 'recording' | 'scheduled' | 'finished',
  startMin: number,
  endMin: number,
  backend: 'mirakc' | 'edcb' = 'mirakc',
) {
  seq += 1;
  const id = 810_000_000_000 + seq;
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId: world.channelId,
      eventId: seq,
      startAt: minutes(startMin),
      endAt: minutes(endMin),
      durationMs: (endMin - startMin) * 60_000,
      name: `番組${seq}`,
    });
  await world.db.insert(reservations).values({
    programId: id,
    channelId: world.channelId,
    mode: 'tuner',
    backend,
    status,
    startAt: minutes(startMin),
    endAt: minutes(endMin),
  });
}

const revisionOf = async (id: number) =>
  (await world.db.select().from(configRevisions).where(eq(configRevisions.id, id)))[0];

/** 延ばしたあとに積み直された仕事（別のID）を探す */
async function deferredJob(revisionId: number, retryAt: Date) {
  return world.queues.mirakcConfig.getJob(
    jobIds.mirakcConfigDeferred(revisionId, retryAt.getTime()),
  );
}

describe('予約録画のための反映の延期', () => {
  it('Miruneの予約が録画中なら、Bの反映を延ばし、録画が終わる時刻に確かめ直す。画面用に版へ案内を書く', async () => {
    await addReservation('recording', -20, 40);
    const revisionId = await insertB();

    const summary = await applyRevision(deps(), revisionId, { timeoutMs: 300, pollMs: 50 });

    expect(summary.outcome).toBe('deferred');
    expect(await exists(join(bDir, 'reload'))).toBe(false);
    const row = await revisionOf(revisionId);
    expect(row?.status).toBe('pending');
    expect(row?.error).toContain('予約録画中のため');
    // 録画が終わる見込み（40分後）に確かめる（5分後より先）
    expect(row?.scheduledAt?.getTime()).toBe(minutes(40).getTime());
    const job = await deferredJob(revisionId, minutes(40));
    expect(job).toBeDefined();
    expect(job?.data.revisionId).toBe(revisionId);
    expect(Math.abs((job?.data.deferredSince ?? 0) - NOW.getTime())).toBeLessThan(5_000);
  });

  it('15分以内に始まる予約があれば延ばす。それより先なら延ばさず反映する', async () => {
    await addReservation('scheduled', DEFER_LEAD_MS / 60_000 - 1, 60);
    const revisionId = await insertB();
    expect((await applyRevision(deps(), revisionId, { timeoutMs: 300, pollMs: 50 })).outcome).toBe(
      'deferred',
    );

    await world.db.delete(reservations);
    await addReservation('scheduled', DEFER_LEAD_MS / 60_000 + 5, 90);
    const second = await insertB();
    const run = await applyRevision(deps(), second, { timeoutMs: 300, pollMs: 50 });
    expect(run.outcome).toBe('failed'); // 延ばさず、反映を始めた（このテストはentrypointを動かさない）
    expect(await exists(join(bDir, 'next', 'config.yml'))).toBe(true);
  });

  it('終わった予約・EDCBの予約は見ない', async () => {
    await addReservation('finished', -90, -30);
    await addReservation('scheduled', 1, 30, 'edcb');
    const revisionId = await insertB();
    const summary = await applyRevision(deps(), revisionId, { timeoutMs: 300, pollMs: 50 });
    expect(summary.outcome).not.toBe('deferred');
  });

  it('Bのrecorders APIに録画中の予約があれば、Miruneの予約になくても延ばす', async () => {
    mock.recordingRecorders = [{ programId: 1, startedAt: NOW.getTime() - 60_000 }];
    const revisionId = await insertB();
    const summary = await applyRevision(deps(), revisionId, { timeoutMs: 300, pollMs: 50 });
    expect(summary.outcome).toBe('deferred');
    // 終わる時刻が分からないときは、5分後に確かめる
    expect(
      Math.abs(
        ((await revisionOf(revisionId))?.scheduledAt?.getTime() ?? 0) - minutes(5).getTime(),
      ),
    ).toBeLessThan(5_000);
  });

  it('最初に延ばした時刻の次のメンテナンス時刻を過ぎたら、予約録画があっても反映する', async () => {
    await addReservation('recording', -20, 600);
    const revisionId = await insertB();
    // 最初に延ばしたのは前の日の18:00。次のメンテナンス時刻（日本時間04:00）はすでに過ぎている
    const summary = await applyRevision(deps(), revisionId, {
      timeoutMs: 300,
      pollMs: 50,
      deferredSince: NOW.getTime() - DAY_MS,
    });
    expect(summary.outcome).not.toBe('deferred');
    expect(await exists(join(bDir, 'next', 'config.yml'))).toBe(true);
  });

  it('次の確かめは、メンテナンス時刻を越えない', async () => {
    await addReservation('recording', -20, 60 * 20);
    const revisionId = await insertB();
    const summary = await applyRevision(deps(), revisionId, { timeoutMs: 300, pollMs: 50 });
    expect(summary.outcome).toBe('deferred');
    // 日本時間の翌04:00 = 19:00 UTC
    expect((await revisionOf(revisionId))?.scheduledAt?.toISOString()).toBe(
      '2026-11-12T19:00:00.000Z',
    );
  });

  it('Aの反映は、予約録画があっても延ばさない', async () => {
    await addReservation('recording', -20, 40);
    const revisionId = await insertB('mirakc_a');
    const summary = await applyRevision(deps(), revisionId, { timeoutMs: 300, pollMs: 50 });
    expect(summary.outcome).not.toBe('deferred');
  });

  it('動いている設定と同じなら、予約録画があっても入れ替えずに反映済みにする', async () => {
    await addReservation('recording', -20, 40);
    const revisionId = await insertB();
    await mkdir(join(bDir, 'current'), { recursive: true });
    await writeFile(
      join(bDir, 'current', 'config.yml'),
      'server:\n  addrs:\n    - http: 0.0.0.0:40773\n',
    );
    const summary = await applyRevision(deps(), revisionId, { timeoutMs: 300, pollMs: 50 });
    expect(summary).toMatchObject({ outcome: 'applied', reason: 'unchanged' });
  });
});
