import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  runMigrations,
  seed,
} from '@mirune/shared/db';
import {
  type TestService,
  createRecording,
  startTestPostgres,
  withRecording,
} from '@mirune/shared/testing';
import { GET as getMeta } from '../app/api/storyboards/[mediaId]/route';
import { GET as getSheet } from '../app/api/storyboards/[mediaId]/[sheet]/route';

/*
 * ストーリーボードを配るAPI（GET /api/storyboards/:mediaId、/api/storyboards/:mediaId/:sheet。docs/design/storyboard.md §5）を、
 * 本物のPostgresと実際のファイルで確かめる。場所はDBの実体のパスの隣だけから作り、置き場の外・消えた実体・形の違う
 * 番号は404にする。
 */

const holder = vi.hoisted((): { db: Database | undefined; root: string } => ({
  db: undefined,
  root: '',
}));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./env', () => ({ getEnv: () => ({ MIRUNE_ARCHIVE_ROOT: holder.root }) }));

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let outside: string;
let channelId: number;

const META = {
  version: 1,
  intervalSec: 10,
  tileWidth: 160,
  tileHeight: 90,
  cols: 10,
  rows: 10,
  count: 12,
  sheets: 1,
  shiftSec: 0,
};
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  holder.db = db;
  holder.root = await mkdtemp(join(tmpdir(), 'sb-web-archive-'));
  outside = await mkdtemp(join(tmpdir(), 'sb-web-outside-'));
  await runMigrations(db, migrationsFolder);
  await seed(db);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
  await rm(holder.root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
}, 60_000);

beforeEach(async () => {
  await db.execute(
    sql`truncate table program_media, recordings, programs, channels restart identity cascade`,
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
});

/** 変換済みの実体を、dirの下のファイルを指して1つ作る */
async function addMedia(dir: string, name: string): Promise<number> {
  const { programId } = await createRecording(db, { channelId });
  const [media] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId,
        kind: 'converted',
        status: 'ready',
        path: join(dir, `${name}.ts`),
        durationMs: 120_000,
      }),
    )
    .returning({ id: programMedia.id });
  if (media === undefined) throw new Error('実体を作れなかった');
  return media.id;
}

const meta = (id: string) =>
  getMeta(new Request('http://localhost/x'), { params: Promise.resolve({ mediaId: id }) });
const sheet = (id: string, n: string) =>
  getSheet(new Request('http://localhost/x'), {
    params: Promise.resolve({ mediaId: id, sheet: n }),
  });

describe('GET /api/storyboards', () => {
  it('置き場にある索引と画像を、キャッシュの見出しつきで配る', async () => {
    const id = await addMedia(holder.root, 'a');
    await writeFile(join(holder.root, 'a.sb.json'), JSON.stringify(META));
    await writeFile(join(holder.root, 'a.sb-0.jpg'), JPEG);

    const m = await meta(String(id));
    expect(m.status).toBe(200);
    expect(await m.json()).toEqual(META);
    expect(m.headers.get('cache-control')).toBe('private, max-age=300');

    const s = await sheet(String(id), '0');
    expect(s.status).toBe(200);
    expect(s.headers.get('content-type')).toBe('image/jpeg');
    expect(s.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(Buffer.from(await s.arrayBuffer())).toEqual(JPEG);
  });

  it('まだ作っていない（ファイルがない）実体は404', async () => {
    const id = await addMedia(holder.root, 'b');
    expect((await meta(String(id))).status).toBe(404);
    expect((await sheet(String(id), '0')).status).toBe(404);
  });

  it('置き場の外を指す実体は、ファイルがあっても404', async () => {
    const id = await addMedia(outside, 'c');
    await writeFile(join(outside, 'c.sb.json'), JSON.stringify(META));
    await writeFile(join(outside, 'c.sb-0.jpg'), JPEG);
    expect((await meta(String(id))).status).toBe(404);
    expect((await sheet(String(id), '0')).status).toBe(404);
  });

  it('消えた実体は404、形の違う番号も404', async () => {
    const id = await addMedia(holder.root, 'd');
    await writeFile(join(holder.root, 'd.sb.json'), JSON.stringify(META));
    await db.update(programMedia).set({ deletedAt: new Date() }).where(eq(programMedia.id, id));
    expect((await meta(String(id))).status).toBe(404);
    for (const bad of ['abc', '1.5', '../1', '-1']) {
      expect((await meta(bad)).status, bad).toBe(404);
      expect((await sheet(bad, '0')).status, bad).toBe(404);
    }
    expect((await sheet(String(id), '../0')).status).toBe(404);
    expect((await sheet(String(id), '0000')).status).toBe(404);
  });

  it('古い形・壊れた索引は404（絵なしとして扱う）', async () => {
    const id = await addMedia(holder.root, 'e');
    await writeFile(join(holder.root, 'e.sb.json'), JSON.stringify({ ...META, version: 99 }));
    expect((await meta(String(id))).status).toBe(404);
    await writeFile(join(holder.root, 'e.sb.json'), 'not json');
    expect((await meta(String(id))).status).toBe(404);
  });
});
