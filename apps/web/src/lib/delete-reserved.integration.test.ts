import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  programs,
  reservations,
  runMigrations,
  seed,
  settings,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import type * as DeleteReservedModule from './delete-reserved';
import { DELETE } from '../app/api/programs/[programId]/recordings/route';

/*
 * 予約で録った番組の手での削除のAPI（DELETE /api/programs/:programId/recordings）。routeの関数を、本物のPostgresで呼ぶ。
 * 削除そのものはcoordinatorが行う（apps/worker/.../delete-reserved.integration.test.ts）。ここでは受付の判定と応答を確かめる：
 * 全録の番組は409、録画中は409、実体がない番組は404、受け付けたら依頼を積み、終わるのを待って200（待ち切れなければ202）。
 */

const holder = vi.hoisted(
  (): {
    db: Database | undefined;
    signalled: number[];
    onSignal: (id: number) => Promise<void>;
  } => ({
    db: undefined,
    signalled: [],
    onSignal: () => Promise.resolve(),
  }),
);
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./signals', () => ({
  signalDeleteReserved: async (programId: number) => {
    holder.signalled.push(programId);
    await holder.onSignal(programId);
  },
}));
// 待ち切れない場合の確認を速くするため、待ちの上限を短くする
vi.mock('./delete-reserved', async (importOriginal) => {
  const actual = await importOriginal<typeof DeleteReservedModule>();
  return {
    ...actual,
    waitForDeleted: (db: Database, programId: number) =>
      actual.waitForDeleted(db, programId, { timeoutMs: 400, intervalMs: 50 }),
  };
});

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId: number;
let sequence = 1;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 8 });
  db = handle.db;
  holder.db = db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await db.execute(
    sql`truncate table reservations, notifications, program_media, programs, channels restart identity cascade`,
  );
  await db.delete(settings);
  await seed(db);
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32738,
      serviceId: 1040,
      mirakcServiceId: 32738 * 100000 + 1040,
      name: '日テレ１',
      type: 'GR',
      channel: '25',
      transportGroup: 'GR25',
      timeshiftEnabled: true,
    })
    .returning();
  if (channel === undefined) throw new Error('局を作れなかった');
  channelId = channel.id;
  holder.signalled = [];
  holder.onSignal = () => Promise.resolve();
});

async function addProgram(
  media: { kind: 'broadcast' | 'converted'; status: string; origin: string }[],
): Promise<number> {
  sequence += 1;
  const programId = 327380106010000 + sequence;
  const startAt = new Date(Date.now() - 86_400_000);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId,
      eventId: sequence,
      startAt,
      endAt: new Date(startAt.getTime() + 3_600_000),
      durationMs: 3_600_000,
      name: `番組${sequence}`,
    });
  for (const m of media) {
    await db.insert(programMedia).values(
      await withRecording(db, {
        programId,
        kind: m.kind,
        status: m.status as 'ready',
        origin: m.origin as 'reservation',
      }),
    );
  }
  return programId;
}

const call = (programId: number | string) =>
  DELETE(new Request('http://localhost/api/programs/x/recordings', { method: 'DELETE' }), {
    params: Promise.resolve({ programId: String(programId) }),
  });
const body = async (response: Response) => (await response.json()) as Record<string, unknown>;

describe('DELETE /api/programs/:programId/recordings', () => {
  it('予約で録った番組は依頼を積み、coordinatorが消し終えたら200', async () => {
    const programId = await addProgram([
      { kind: 'broadcast', status: 'recorded', origin: 'reservation' },
      { kind: 'converted', status: 'ready', origin: 'reservation' },
    ]);
    // coordinatorの代わり：依頼を受けたら実体を消した状態にする
    holder.onSignal = async (id) => {
      await db
        .update(programMedia)
        .set({ status: 'deleted', deletedAt: new Date() })
        .where(eq(programMedia.programId, id));
    };

    const response = await call(programId);

    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ deleted: true });
    expect(holder.signalled).toEqual([programId]);
  });

  it('依頼は積んだが、まだ終わっていなければ202', async () => {
    const programId = await addProgram([
      { kind: 'broadcast', status: 'recorded', origin: 'reservation' },
    ]);

    const response = await call(programId);

    expect(response.status).toBe(202);
    expect(await body(response)).toEqual({ deleted: false });
    expect(holder.signalled).toEqual([programId]);
  });

  it('変換の途中でも受け付ける（取り消しはcoordinatorが行う）', async () => {
    const programId = await addProgram([
      { kind: 'broadcast', status: 'recorded', origin: 'reservation' },
      { kind: 'converted', status: 'encoding', origin: 'reservation' },
    ]);

    expect((await call(programId)).status).toBe(202);
    expect(holder.signalled).toEqual([programId]);
  });

  it('全録の番組は409 not_reserved。依頼を積まない', async () => {
    const programId = await addProgram([
      { kind: 'broadcast', status: 'available', origin: 'timeshift' },
      { kind: 'converted', status: 'ready', origin: 'timeshift' },
    ]);

    const response = await call(programId);

    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: 'not_reserved' });
    expect(holder.signalled).toEqual([]);
  });

  it('予約が録画中なら409 recording', async () => {
    const programId = await addProgram([
      { kind: 'broadcast', status: 'recorded', origin: 'reservation' },
    ]);
    await db.insert(reservations).values({
      programId,
      channelId,
      mode: 'tuner',
      backend: 'mirakc',
      status: 'recording',
      startAt: new Date(Date.now() - 600_000),
      endAt: new Date(Date.now() + 600_000),
    });

    const response = await call(programId);

    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: 'recording' });
    expect(holder.signalled).toEqual([]);
  });

  it('消せる実体がない番組、ない番組は404。番号が不正なら400', async () => {
    const gone = await addProgram([]);
    expect((await call(gone)).status).toBe(404);
    expect((await call(999)).status).toBe(404);
    expect((await call('abc')).status).toBe(400);
    expect(holder.signalled).toEqual([]);
  });
});
