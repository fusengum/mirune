import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  captures,
  channels,
  createDb,
  programMedia,
  programs,
  runMigrations,
  seed,
  users,
} from '@mirune/shared/db';
import { ensureTestViewer } from '@mirune/shared/testing';
import type { CaptureRequest } from '@mirune/shared/playback';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import type * as StreamerModule from './streamer';
import { POST } from '../app/api/captures/route';
import { DELETE } from '../app/api/captures/[id]/route';
import { captureFileName, listCaptures } from './captures';

/*
 * キャプチャのAPI（POST /api/captures、DELETE /api/captures/:id）と一覧（docs/design/capture.md §5、§6）を、
 * 本物のPostgresで確かめる。streamer（1枚を取り出してファイルを書く）は差し替える。
 */

const ARCHIVE = '/srv/mirune/archive';
const holder = vi.hoisted(
  (): {
    db: Database | undefined;
    /** 今のユーザー */
    user: { id: number } | null;
    requests: CaptureRequest[];
    deleted: string[];
    fail: string | null;
  } => ({ db: undefined, user: null, requests: [], deleted: [], fail: null }),
);
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./current-user', () => ({ getCurrentUser: () => Promise.resolve(holder.user) }));
vi.mock('./env', () => ({
  getEnv: () => ({ MIRUNE_ARCHIVE_ROOT: ARCHIVE, MIRUNE_STREAMER_URL: 'http://worker:9100' }),
}));
vi.mock('./streamer', async (importOriginal) => {
  const actual = await importOriginal<typeof StreamerModule>();
  return {
    ...actual,
    captureStreamer: (_url: string, request: CaptureRequest) => {
      if (holder.fail !== null) {
        return Promise.reject(new actual.StreamerError(holder.fail as 'capture_busy', 'x'));
      }
      holder.requests.push(request);
      const n = holder.requests.length;
      return Promise.resolve({
        file: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}.jpg`,
        width: 1920,
        height: 1080,
        sizeBytes: 400_000,
      });
    },
    deleteStreamerCapture: (_url: string, file: string) => {
      holder.deleted.push(file);
      return Promise.resolve();
    },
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
let viewerId = 0;
let otherId = 0;
const START = new Date('2026-11-14T12:00:00Z');

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 8 });
  db = handle.db;
  holder.db = db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  viewerId = (await ensureTestViewer(db)).id;
  const [other] = await db
    .insert(users)
    .values({ login: 'viewer:other', displayName: 'そら', sortOrder: 1 })
    .returning({ id: users.id });
  otherId = other?.id ?? 0;
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await db.execute(
    sql`truncate table captures, program_media, recordings, programs, channels restart identity cascade`,
  );
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: 32736 * 100000 + 1024,
      name: 'ＮＨＫ総合',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: true,
    })
    .returning();
  if (channel === undefined) throw new Error('局を作れなかった');
  channelId = channel.id;
  holder.user = { id: viewerId };
  holder.requests = [];
  holder.deleted = [];
  holder.fail = null;
});

/** 番組と、変換済みの実体を1つ作る。番組と実体の番号を返す */
async function addConverted(): Promise<{ programId: number; mediaId: number }> {
  sequence += 1;
  const programId = 327360102410000 + sequence;
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId,
      eventId: sequence,
      startAt: START,
      endAt: new Date(START.getTime() + 3_600_000),
      durationMs: 3_600_000,
      name: 'ニュース７',
    });
  const [media] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId,
        kind: 'converted',
        status: 'ready',
        path: `${ARCHIVE}/27/2026/11/news.ts`,
        durationMs: 3_600_000,
      }),
    )
    .returning();
  if (media === undefined) throw new Error('実体を作れなかった');
  return { programId, mediaId: media.id };
}

const post = (body: unknown) =>
  POST(
    new Request('http://localhost/api/captures', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
const del = (id: number | string) =>
  DELETE(new Request('http://localhost/api/captures/x', { method: 'DELETE' }), {
    params: Promise.resolve({ id: String(id) }),
  });

describe('POST /api/captures', () => {
  it('再生元はDBの値で頼み、番組名・局・放送の開始時刻を写して行を足す', async () => {
    const { programId, mediaId } = await addConverted();
    const png = Buffer.from('fake').toString('base64');

    const response = await post({ mediaId, recordSec: 725.4, lineSec: 725.4, captionsPng: png });

    expect(response.status).toBe(201);
    expect(holder.requests).toEqual([
      {
        source: 'converted',
        path: `${ARCHIVE}/27/2026/11/news.ts`,
        mediaId,
        atSec: 725.4,
        overlayPng: png,
      },
    ]);
    const [row] = await db.select().from(captures);
    expect(row).toMatchObject({
      userId: viewerId,
      programId,
      mediaId,
      variant: 'converted',
      withCaptions: true,
      title: 'ニュース７',
      channelName: 'ＮＨＫ総合',
      programStartAt: START,
      width: 1920,
    });
  });

  it('壊れた本文は400、知らない実体は404、streamerが処理中なら503', async () => {
    const { mediaId } = await addConverted();
    expect((await post({ mediaId, recordSec: -1, lineSec: 0 })).status).toBe(400);
    expect((await post({ mediaId, recordSec: 1, lineSec: 0, captionsPng: '***' })).status).toBe(
      400,
    );
    expect((await post({ mediaId: mediaId + 99, recordSec: 1, lineSec: 1 })).status).toBe(404);
    holder.fail = 'capture_busy';
    expect((await post({ mediaId, recordSec: 1, lineSec: 1 })).status).toBe(503);
    holder.fail = 'start_failed';
    expect((await post({ mediaId, recordSec: 1, lineSec: 1 })).status).toBe(502);
    expect(await db.select().from(captures)).toEqual([]);
  });

  it('ユーザーを選んでいなければ401（撮らない）', async () => {
    const { mediaId } = await addConverted();
    holder.user = null;
    expect((await post({ mediaId, recordSec: 1, lineSec: 1 })).status).toBe(401);
    expect(holder.requests).toEqual([]);
  });
});

describe('一覧と削除', () => {
  it('録画が削除されても行は残り、「この場面から再生」の実体はなくなる', async () => {
    const { mediaId } = await addConverted();
    await post({ mediaId, recordSec: 10, lineSec: 10 });
    expect((await listCaptures(db, 1, viewerId)).items[0]).toMatchObject({
      title: 'ニュース7',
      channelName: 'NHK総合',
      lineSec: 10,
      withCaptions: false,
      playMediaId: mediaId,
    });

    await db
      .update(programMedia)
      .set({ status: 'deleted', deletedAt: new Date() })
      .where(eq(programMedia.id, mediaId));
    const listed = await listCaptures(db, 1, viewerId);
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.playMediaId).toBeNull();
  });

  it('削除は行を消し、streamerにファイルを消してもらう。2回目は404', async () => {
    const { mediaId } = await addConverted();
    await post({ mediaId, recordSec: 10, lineSec: 10 });
    const [row] = await db.select().from(captures);
    if (row === undefined) throw new Error('行がない');

    expect((await del(row.id)).status).toBe(204);
    expect(holder.deleted).toEqual([row.fileName]);
    expect(await db.select().from(captures)).toEqual([]);
    expect((await del(row.id)).status).toBe(404);
    expect((await del('abc')).status).toBe(404);
  });

  it('一覧と削除は、自分のものと共通のもの。ほかの人のものは見えず、消せない', async () => {
    const { mediaId } = await addConverted();
    await post({ mediaId, recordSec: 1, lineSec: 1 });
    await post({ mediaId, recordSec: 2, lineSec: 2 });
    await post({ mediaId, recordSec: 3, lineSec: 3 });
    const [mine, common, others] = await db.select().from(captures).orderBy(captures.id);
    await db
      .update(captures)
      .set({ userId: null })
      .where(eq(captures.id, common?.id ?? 0));
    await db
      .update(captures)
      .set({ userId: otherId })
      .where(eq(captures.id, others?.id ?? 0));

    const listed = await listCaptures(db, 1, viewerId);
    expect(listed.total).toBe(2);
    expect(listed.items.map((item) => item.id).sort()).toEqual([mine?.id, common?.id].sort());
    // ほかの人のものは消せない（404）。共通のものは誰でも消せる
    expect((await del(others?.id ?? 0)).status).toBe(404);
    expect(
      await db
        .select()
        .from(captures)
        .where(eq(captures.id, others?.id ?? 0)),
    ).toHaveLength(1);
    expect((await del(common?.id ?? 0)).status).toBe(204);
    expect((await listCaptures(db, 1, otherId)).total).toBe(1);
  });

  it('ダウンロードの名前は「放送日_局_番組名_場面の時刻.jpg」', () => {
    expect(
      captureFileName({
        title: 'ニュース７',
        channelName: 'ＮＨＫ総合',
        programStartAt: START,
        lineSec: 3725,
      }),
    ).toBe('20261114_NHK総合_ニュース7_1h02m05s.jpg');
  });
});
