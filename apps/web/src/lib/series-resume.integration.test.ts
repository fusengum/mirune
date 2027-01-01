import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  programs,
  runMigrations,
  series,
} from '@mirune/shared/db';
import {
  type TestService,
  startTestPostgres,
  withRecording,
  ensureTestViewer,
} from '@mirune/shared/testing';
import { GET } from '../app/series/[seriesId]/play/route';
import { getResumeEpisode } from './series';
import { setWatched } from './watch-states';

const holder = vi.hoisted((): { db: Database | undefined } => ({ db: undefined }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
// 要求の外で呼ぶので、端末の印（Cookie）はなし。ユーザーが1人なので、その人が今の人になる
vi.mock('next/headers', () => ({ cookies: () => Promise.resolve({ get: () => undefined }) }));

/*
 * 「続きから見る」（docs/design/series-playthrough.md §5.3、§8.1）を、本物のPostgresで確かめる：
 * 見終わっていない最も古い回、全部視聴済みなら最も古い回、録画のない回・録画中・別のシリーズは選ばない、
 * 口（GET /series/<シリーズ>/play）の303の送り先。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId = 0;
let userId = 0;
let seq = 0;

const DAY = 86_400_000;
const MINUTE = 60_000;
const BASE = new Date('2026-10-01T12:00:00Z').getTime();

async function addSeries(key: string): Promise<number> {
  const [row] = await db
    .insert(series)
    .values({ key, name: key, channelId, basis: 'title_slot' as const })
    .returning({ id: series.id });
  return row?.id ?? 0;
}

async function addEpisode(
  seriesId: number,
  dayOffset: number,
  media: 'converted' | 'broadcast' | 'recording' | 'none' = 'converted',
): Promise<number> {
  seq += 1;
  const id = 740_000_000_000 + seq;
  const startAt = new Date(BASE + dayOffset * DAY);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: seq,
      startAt,
      endAt: new Date(startAt.getTime() + 30 * MINUTE),
      durationMs: 30 * MINUTE,
      name: `帯番組 ${seq}`,
      seriesId,
    });
  if (media === 'none') return id;
  const converted = media === 'converted';
  await db.insert(programMedia).values(
    await withRecording(db, {
      programId: id,
      kind: converted ? 'converted' : 'broadcast',
      status: converted ? 'ready' : media === 'recording' ? 'recording' : 'available',
      quality: converted ? 'standard' : null,
      path: converted ? `/srv/archive/${id}.mp4` : null,
      durationMs: 30 * MINUTE,
      mirakcRecorder: 'ch_x',
      mirakcRecordId: seq,
      recordedFrom: startAt,
      thumbnailPath: converted ? `/srv/archive/${id}.jpg` : null,
    }),
  );
  return id;
}

const resumeOf = (seriesId: number) => getResumeEpisode(db, { seriesId, userId });

async function mediaIdOf(programId: number): Promise<number> {
  const [row] = await db
    .select({ id: programMedia.id })
    .from(programMedia)
    .where(eq(programMedia.programId, programId));
  return row?.id ?? 0;
}

async function playOf(seriesId: string) {
  const response = await GET(new Request(`http://localhost/series/${seriesId}/play`), {
    params: Promise.resolve({ seriesId }),
  });
  return { status: response.status, location: response.headers.get('location') };
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  holder.db = db;
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1040,
      mirakcServiceId: 32736 * 100000 + 1040,
      name: 'テレビA',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      sortOrder: 1,
    })
    .returning({ id: channels.id });
  channelId = channel?.id ?? 0;
  userId = (await ensureTestViewer(db)).id;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('getResumeEpisode', () => {
  it('見終わっていない最も古い回。見終わった回は先頭にあってもとばす', async () => {
    const id = await addSeries('slot:resume-a');
    const first = await addEpisode(id, 0);
    const second = await addEpisode(id, 7);
    await addEpisode(id, 14);
    await setWatched(db, userId, first, true);
    expect((await resumeOf(id))?.programId).toBe(second);
  });

  it('全部が視聴済みなら、最も古い回', async () => {
    const id = await addSeries('slot:resume-b');
    const first = await addEpisode(id, 0);
    const second = await addEpisode(id, 7);
    await setWatched(db, userId, first, true);
    await setWatched(db, userId, second, true);
    expect((await resumeOf(id))?.programId).toBe(first);
  });

  it('録画のない回・録画中・別のシリーズは選ばない。全録だけの回は選ぶ', async () => {
    const id = await addSeries('slot:resume-c');
    const other = await addSeries('slot:resume-c-other');
    await addEpisode(id, 0, 'none');
    await addEpisode(id, 1, 'recording');
    await addEpisode(other, 2);
    const wanted = await addEpisode(id, 10, 'broadcast');
    expect((await resumeOf(id))?.programId).toBe(wanted);
  });

  it('再生できる回がなければnull', async () => {
    const id = await addSeries('slot:resume-d');
    await addEpisode(id, 0, 'none');
    expect(await resumeOf(id)).toBeNull();
  });
});

describe('GET /series/[seriesId]/play', () => {
  it('開く回の再生画面へ303で送る', async () => {
    const id = await addSeries('slot:resume-e');
    const program = await addEpisode(id, 0);
    const result = await playOf(String(id));
    expect(result.status).toBe(303);
    expect(result.location).toBe(`/watch/${await mediaIdOf(program)}?via=series`);
  });

  it('再生できる回がない・シリーズがない・番号が読めないときは、録画一覧へ303で送る', async () => {
    const id = await addSeries('slot:resume-f');
    await addEpisode(id, 0, 'none');
    for (const seriesId of [String(id), '999999999', 'abc', '0']) {
      expect(await playOf(seriesId)).toEqual({ status: 303, location: '/programs' });
    }
  });
});
