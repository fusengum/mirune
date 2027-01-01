import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  programs,
  runMigrations,
  seed,
  settings,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import { GET } from '../app/api/detached-rings/route';
import { POST } from '../app/api/detached-rings/purge/route';

/*
 * 全録から外した局のリングの今すぐ削除（POST /api/detached-rings/purge）と一覧（GET /api/detached-rings）。
 * routeの関数を本物のPostgresで呼ぶ。リングを元にした変換を待っている番組があれば409で受け付けず、変換が完了したら依頼を積む。
 * 削除そのものと、削除の直前の確かめはworker（apps/worker/.../detached.integration.test.ts）。
 */

const holder = vi.hoisted((): { db: Database | undefined; signalled: (number | null)[] } => ({
  db: undefined,
  signalled: [],
}));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./signals', () => ({
  signalPurgeDetached: (serviceId: number | null) => {
    holder.signalled.push(serviceId);
    return Promise.resolve();
  },
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

const NHK = 3273601024;

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId: number;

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
    sql`truncate table program_media, recordings, programs, channels restart identity cascade`,
  );
  await db.delete(settings);
  await seed(db);
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: NHK,
      name: 'NHK総合１',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: false,
    })
    .returning();
  if (channel === undefined) throw new Error('局を作れなかった');
  channelId = channel.id;
  holder.signalled = [];
});

/** 外した局のリングにある番組と、その変換の行（待ち）を作る。変換の行の番号を返す */
async function addDetachedWithConversion(): Promise<number> {
  const programId = 327360102410001;
  const startAt = new Date(Date.now() - 86_400_000);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId,
      eventId: 1,
      startAt,
      endAt: new Date(startAt.getTime() + 3_600_000),
      durationMs: 3_600_000,
      name: '番組1',
    });
  const [dr] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId,
        kind: 'broadcast',
        status: 'detached',
        mirakcRecorder: `ch_${NHK}`,
        mirakcRecordId: 1_790_000_200,
        path: `/ring/orphan/${NHK}.ts.1794000000`,
        dataPath: `/ring/orphan/${NHK}.json.1794000000`,
        sizeBytes: 188_000,
        detachedAt: new Date(Date.now() - 3_600_000),
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    )
    .returning();
  if (dr === undefined) throw new Error('DRを作れなかった');
  const [converted] = await db
    .insert(programMedia)
    .values({ programId, recordingId: dr.recordingId, kind: 'converted', status: 'queued' })
    .returning({ id: programMedia.id });
  if (converted === undefined) throw new Error('変換の行を作れなかった');
  return converted.id;
}

const purge = (serviceId: number | null) =>
  POST(
    new Request('http://localhost/api/detached-rings/purge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serviceId }),
    }),
  );

describe('POST /api/detached-rings/purge', () => {
  it('変換を待っている番組があれば409で受け付けず、変換が完了したら依頼を積む', async () => {
    const convertedId = await addDetachedWithConversion();

    const list = (await (await GET()).json()) as { rings: { waiting: unknown }[] };
    expect(list.rings.map((ring) => ring.waiting)).toEqual([{ convert: 1, copy: 0 }]);

    for (const serviceId of [NHK, null]) {
      const refused = await purge(serviceId);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({
        error: 'ring_in_use',
        waiting: { convert: 1, copy: 0 },
      });
    }
    expect(holder.signalled).toEqual([]);

    await db.update(programMedia).set({ status: 'ready' }).where(eq(programMedia.id, convertedId));
    const accepted = await purge(NHK);
    expect(accepted.status).toBe(202);
    expect(holder.signalled).toEqual([NHK]);
  });

  it('ほかの局の待ちは、指定した局の削除を止めない', async () => {
    await addDetachedWithConversion();
    const response = await purge(3273601032);
    expect(response.status).toBe(202);
  });
});
