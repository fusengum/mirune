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
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import { getNextEpisode } from './series';
import { setWatched } from './watch-states';

/*
 * 連続再生の次の回を、本物のPostgresで確かめる（docs/design/series-playthrough.md §5）：
 * 放送が後で最も近い回、全録だけの回も候補、録画のない回・消えた実体・録画中・別のシリーズは選ばない、
 * 視聴済みをとばす設定、話数がとんだときの案内。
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
let otherSeriesId = 0;
let seq = 0;

const DAY = 86_400_000;
const MINUTE = 60_000;
const BASE = new Date('2026-10-01T12:00:00Z').getTime();

interface EpisodeOptions {
  media?: 'converted' | 'broadcast' | 'recording' | 'none' | 'deleted';
  episode?: number;
  seriesId?: number | null;
}

async function addEpisode(dayOffset: number, options: EpisodeOptions = {}): Promise<number> {
  seq += 1;
  const id = 730_000_000_000 + seq;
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
      eitSeries:
        options.episode === undefined ? null : { name: '帯番組', episode: options.episode },
      seriesId: options.seriesId === undefined ? seriesId : options.seriesId,
    });
  const kind = options.media ?? 'converted';
  if (kind === 'none') return id;
  const converted = kind === 'converted';
  await db.insert(programMedia).values(
    await withRecording(db, {
      programId: id,
      kind: converted ? 'converted' : 'broadcast',
      status: converted ? 'ready' : kind === 'recording' ? 'recording' : 'available',
      quality: converted ? 'standard' : null,
      path: converted ? `/srv/archive/${id}.mp4` : null,
      durationMs: 30 * MINUTE,
      mirakcRecorder: 'ch_x',
      mirakcRecordId: seq,
      recordedFrom: startAt,
      thumbnailPath: converted ? `/srv/archive/${id}.jpg` : null,
      ...(kind === 'deleted' ? { deletedAt: new Date() } : {}),
    }),
  );
  return id;
}

async function nextOf(programId: number) {
  return getNextEpisode(db, { programId, userId });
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
  const rows = await db
    .insert(series)
    .values([
      { key: 'slot:next-a', name: '帯番組', channelId, basis: 'title_slot' as const },
      { key: 'slot:next-b', name: '別の番組', channelId, basis: 'title_slot' as const },
    ])
    .returning({ id: series.id });
  seriesId = rows[0]?.id ?? 0;
  otherSeriesId = rows[1]?.id ?? 0;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('getNextEpisode', () => {
  it('番組がなければnull（APIは404）', async () => {
    expect(await nextOf(999_999_999_999)).toBeNull();
  });

  it('シリーズのない番組、後の回がない番組は次なし。設定の既定は自動オン', async () => {
    const lone = await addEpisode(0, { seriesId: null });
    expect(await nextOf(lone)).toEqual({ next: null, autoNext: true });
    const last = await addEpisode(1000);
    expect((await nextOf(last))?.next).toBeNull();
  });

  it('放送が後で最も近い回。全録だけ（DRのみ）の回も選び、その実体を開く。古い回へは戻らない', async () => {
    const old = await addEpisode(2000);
    const now = await addEpisode(2010);
    const near = await addEpisode(2017, { media: 'broadcast' });
    await addEpisode(2024);
    expect(old).toBeLessThan(near);
    const result = await nextOf(now);
    expect(result?.next).toMatchObject({ programId: near, hasThumbnail: false });
    expect((await nextOf(old))?.next?.programId).toBe(now);
  });

  it('録画のない回・消えた実体・録画中・別のシリーズは選ばない', async () => {
    const now = await addEpisode(3000);
    await addEpisode(3001, { media: 'none' });
    await addEpisode(3002, { media: 'deleted' });
    await addEpisode(3003, { media: 'recording' });
    await addEpisode(3004, { seriesId: otherSeriesId });
    const wanted = await addEpisode(3010);
    expect((await nextOf(now))?.next?.programId).toBe(wanted);
  });

  it('放送が同じ時刻の2本は番号の小さい方から', async () => {
    const now = await addEpisode(4000);
    const a = await addEpisode(4007);
    const b = await addEpisode(4007);
    expect(a).toBeLessThan(b);
    expect((await nextOf(now))?.next?.programId).toBe(a);
    expect((await nextOf(a))?.next?.programId).toBe(b);
  });

  it('視聴済みの回は、設定がオフなら選び、オンならとばす。見ている途中の回はとばさない', async () => {
    const now = await addEpisode(5000);
    const watched = await addEpisode(5007);
    const wanted = await addEpisode(5014);
    await setWatched(db, userId, watched, true);
    expect((await nextOf(now))?.next?.programId).toBe(watched);

    await db.update(users).set({ skipWatchedEpisodes: true }).where(eq(users.id, userId));
    try {
      expect((await nextOf(now))?.next?.programId).toBe(wanted);
      await setWatched(db, userId, watched, false);
      expect((await nextOf(now))?.next?.programId).toBe(watched);
    } finally {
      await db.update(users).set({ skipWatchedEpisodes: false }).where(eq(users.id, userId));
    }
  });

  it('自動の再生の設定を返す', async () => {
    const now = await addEpisode(6000);
    await addEpisode(6007);
    await db.update(users).set({ autoNextEpisode: false }).where(eq(users.id, userId));
    try {
      expect((await nextOf(now))?.autoNext).toBe(false);
    } finally {
      await db.update(users).set({ autoNextEpisode: true }).where(eq(users.id, userId));
    }
  });

  it('話数がとんだときだけ、録画がない回の案内を付ける。回の名前は話数', async () => {
    const now = await addEpisode(7000, { episode: 5 });
    await addEpisode(7007, { media: 'none', episode: 6 });
    const seventh = await addEpisode(7014, { episode: 7 });
    const result = await nextOf(now);
    expect(result?.next).toMatchObject({
      programId: seventh,
      title: '第7話',
      skippedText: '第6話は録画がありません。',
    });
    expect((await nextOf(seventh))?.next?.skippedText ?? null).toBeNull();
  });
});
