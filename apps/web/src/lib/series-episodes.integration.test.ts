import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  programs,
  runMigrations,
  series,
  users,
} from '@mirune/shared/db';
import { SERIES_EPISODE_LIMIT } from './series-episodes';
import { listSeriesEpisodes } from './series';
import { saveWatchPosition } from './watch-states';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';

/*
 * 再生画面の「同じシリーズ」のカードに並べる回を、本物のPostgresで確かめる：新しい順、開いている番組は除く、
 * 再生できる回のみ、最大5本、変換済みがなければDR（放送画質）、話数の表記、見ている途中の印。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId = 0;
let userId = 0;
let seriesId = 0;
let seq = 0;

const DAY = 86_400_000;
const MINUTE = 60_000;
const BASE = new Date('2026-10-01T12:00:00Z').getTime();

async function addEpisode(
  dayOffset: number,
  options: {
    media?: 'converted' | 'broadcast' | 'none';
    eitSeries?: unknown;
    inSeries?: boolean;
  } = {},
): Promise<{ programId: number; mediaId: number | null }> {
  seq += 1;
  const id = 720_000_000_000 + seq;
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
      name: `連続ドラマ ${seq}`,
      eitSeries: options.eitSeries ?? null,
      seriesId: options.inSeries === false ? null : seriesId,
    });
  const kind = options.media ?? 'converted';
  if (kind === 'none') return { programId: id, mediaId: null };
  const [row] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId: id,
        kind,
        status: kind === 'converted' ? 'ready' : 'available',
        quality: kind === 'converted' ? 'standard' : null,
        path: kind === 'converted' ? `/srv/archive/${id}.mp4` : null,
        durationMs: 30 * MINUTE,
        mirakcRecorder: 'ch_x',
        mirakcRecordId: seq,
        recordedFrom: startAt,
        thumbnailPath: kind === 'converted' ? `/srv/archive/${id}.jpg` : null,
      }),
    )
    .returning({ id: programMedia.id });
  return { programId: id, mediaId: row?.id ?? null };
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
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
  const [user] = await db
    .insert(users)
    .values({ login: 'alice@example.com', displayName: 'Alice' })
    .returning({ id: users.id });
  userId = user?.id ?? 0;
  const [row] = await db
    .insert(series)
    .values({ key: 'slot:test', name: '連続ドラマ', channelId, basis: 'title_slot' })
    .returning({ id: series.id });
  seriesId = row?.id ?? 0;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('同じシリーズの回', () => {
  it('新しい順に、開いている番組は除き、再生できる回のみ並べる。変換済みがなければDRの番号', async () => {
    const first = await addEpisode(0, { eitSeries: { name: '連続ドラマ', episode: 1 } });
    const second = await addEpisode(7, { eitSeries: { name: '連続ドラマ', episode: 2 } });
    const third = await addEpisode(14, { media: 'broadcast' });
    await addEpisode(21, { media: 'none' }); // 録画がなく再生できない
    await addEpisode(28, { inSeries: false }); // 別のシリーズ
    const current = await addEpisode(35);

    const episodes = await listSeriesEpisodes(db, {
      seriesId,
      excludeProgramId: current.programId,
      userId,
    });

    expect(episodes.map((e) => e.programId)).toEqual([
      third.programId,
      second.programId,
      first.programId,
    ]);
    // DRのみの回：DRの番号、サムネイルなし。話数のない回は番組名
    expect(episodes[0]).toMatchObject({ mediaId: third.mediaId, hasThumbnail: false });
    expect(episodes[0]?.title).toMatch(/^連続ドラマ \d+$/);
    // 変換済みの回：話数の表記、サムネイルあり
    expect(episodes[1]).toMatchObject({
      mediaId: second.mediaId,
      hasThumbnail: true,
      title: '第2話',
    });
    expect(episodes[2]?.title).toBe('第1話');
    expect(episodes[0]?.startAt).toEqual(new Date(BASE + 14 * DAY));
  });

  it(`最大 ${SERIES_EPISODE_LIMIT} 本。新しい回から`, async () => {
    for (let i = 0; i < 6; i += 1) await addEpisode(100 + i);
    const current = await addEpisode(200);
    const episodes = await listSeriesEpisodes(db, {
      seriesId,
      excludeProgramId: current.programId,
      userId,
    });
    expect(episodes).toHaveLength(SERIES_EPISODE_LIMIT);
    const times = episodes.map((e) => e.startAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(times[0]).toBe(BASE + 105 * DAY);
  });

  it('見ている途中の回は、自分の見た割合を持つ', async () => {
    const watching = await addEpisode(300);
    const current = await addEpisode(301);
    expect(await saveWatchPosition(db, userId, watching.mediaId ?? 0, 600)).toBe('saved');
    const episodes = await listSeriesEpisodes(db, {
      seriesId,
      excludeProgramId: current.programId,
      userId,
    });
    const row = episodes.find((e) => e.programId === watching.programId);
    expect(row?.watch?.finished).toBe(false);
    expect(row?.watch?.ratio).toBeCloseTo(600 / 1800, 2);
  });

  it('ほかに再生できる回がなければ空', async () => {
    const [lonely] = await db
      .insert(series)
      .values({ key: 'slot:lonely', name: '単発', channelId, basis: 'title_slot' })
      .returning({ id: series.id });
    const only = await addEpisode(400);
    await db
      .update(programs)
      .set({ seriesId: lonely?.id ?? 0 })
      .where(eq(programs.id, only.programId));
    const episodes = await listSeriesEpisodes(db, {
      seriesId: lonely?.id ?? 0,
      excludeProgramId: only.programId,
      userId,
    });
    expect(episodes).toEqual([]);
  });
});
