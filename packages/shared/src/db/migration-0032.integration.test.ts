import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrations } from './migrate';
import { runMigrationsThrough } from './migration-test-helpers';
import { COUNT_OVERWRITTEN_PROGRAMS_SQL } from './recordings';

/*
 * マイグレーション0032：番組の番号と、録画1回分の表（docs/design/program-identity.md §6.1、§6.5）。
 * 0031までを当てた「今の形」の行を作り、0032を当てて確かめる。確かめること：
 * 今の番組の番号が変わらない、録画の数、DRと変換済みが同じ録画になる、分かれた録画・予約で録った録画、
 * すでに上書きされた番組が別の番組の行に分かれ、録画・残す・続きの位置・予約・ジョブが移る、CM解析が録画に結ばれる。
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const LAST = '0032_program_identity_stage1';

let pg: TestService;
let handle: DatabaseHandle;
let tmp: string;

const NET = 32738;
const SVC = 1040;
const programIdOf = (eventId: number) => NET * 10 ** 10 + SVC * 10 ** 5 + eventId;
const REC = 'ch_3273801040';
const ts = (value: string) => sql`${value}::timestamptz`;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  // 0032を除いた写しで0031まで当てる
  tmp = await mkdtemp(join(tmpdir(), 'mirune-migrations-'));
  await cp(migrationsFolder, tmp, { recursive: true });
  const journalPath = join(tmp, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string }[];
  };
  const lastIdx =
    journal.entries.find((entry) => entry.tag === LAST)?.idx ?? Number.POSITIVE_INFINITY;
  const dropped = journal.entries.filter((entry) => entry.idx >= lastIdx).map((entry) => entry.tag);
  journal.entries = journal.entries.filter((entry) => entry.idx < lastIdx);
  await writeFile(journalPath, JSON.stringify(journal));
  for (const tag of dropped) await rm(join(tmp, `${tag}.sql`));
  await runMigrations(handle.db, tmp);
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
  await rm(tmp, { recursive: true, force: true });
});

/** 今の形の行を入れる（0031までの表。新しい列は触れない） */
async function seedOldShape(): Promise<{ channelId: number; userId: number }> {
  const { db } = handle;
  const exec = (query: ReturnType<typeof sql>) => db.execute(query);
  const [channel] = await exec(
    sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
        VALUES (${NET}, ${SVC}, ${NET * 100000 + SVC}, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
  );
  const [user] = await exec(
    sql`INSERT INTO users (login, display_name) VALUES ('home', 'うち') RETURNING id`,
  );
  const channelId = Number(channel?.id);
  const userId = Number(user?.id);
  const program = (
    eventId: number,
    name: string,
    start: string,
    end: string,
  ): ReturnType<typeof sql> =>
    sql`INSERT INTO programs (id, channel_id, event_id, start_at, end_at, duration_ms, name)
        VALUES (${programIdOf(eventId)}, ${channelId}, ${eventId}, ${ts(start)}, ${ts(end)},
          (extract(epoch from ${ts(end)} - ${ts(start)}) * 1000)::int, ${name})`;
  const media = (
    programId: number,
    kind: 'broadcast' | 'converted',
    options: {
      recorder?: string;
      recordId?: number;
      reservationId?: number;
      origin?: string;
      from: string;
      to: string;
      status?: string;
    },
  ): ReturnType<typeof sql> =>
    sql`INSERT INTO program_media (program_id, kind, status, mirakc_recorder, mirakc_record_id, reservation_id,
          origin, recorded_from, recorded_to, duration_ms)
        VALUES (${programId}, ${kind}, ${options.status ?? (kind === 'broadcast' ? 'available' : 'ready')},
          ${options.recorder ?? null}, ${options.recordId ?? null}, ${options.reservationId ?? null},
          ${options.origin ?? 'timeshift'}, ${ts(options.from)}, ${ts(options.to)}, 3600000)`;

  // 1: DRのみ
  await exec(program(1, 'ただのDR', '2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z'));
  await exec(
    media(programIdOf(1), 'broadcast', {
      recorder: REC,
      recordId: 1000,
      from: '2026-11-10T10:00:00Z',
      to: '2026-11-10T11:00:00Z',
    }),
  );
  // 2: DRと変換済み（同じ記録）
  await exec(program(2, 'DRと変換済み', '2026-11-10T11:00:00Z', '2026-11-10T12:00:00Z'));
  for (const kind of ['broadcast', 'converted'] as const) {
    await exec(
      media(programIdOf(2), kind, {
        recorder: REC,
        recordId: 1001,
        from: '2026-11-10T11:00:00Z',
        to: '2026-11-10T12:00:00Z',
      }),
    );
  }
  // 3: 分かれた録画（同じ番組に記録が2つ）
  await exec(program(3, '分かれた録画', '2026-11-10T12:00:00Z', '2026-11-10T13:00:00Z'));
  await exec(
    media(programIdOf(3), 'broadcast', {
      recorder: REC,
      recordId: 1002,
      from: '2026-11-10T12:00:00Z',
      to: '2026-11-10T12:30:00Z',
    }),
  );
  await exec(
    media(programIdOf(3), 'broadcast', {
      recorder: REC,
      recordId: 1003,
      from: '2026-11-10T12:30:00Z',
      to: '2026-11-10T13:00:00Z',
    }),
  );
  // 4: 予約で録った録画（記録の番号なし。DRと変換済みが同じ予約）
  await exec(program(4, '予約で録った', '2026-11-10T13:00:00Z', '2026-11-10T14:00:00Z'));
  await exec(
    sql`INSERT INTO reservations (start_at, end_at, backend, channel_id, mode, program_id, status)
        VALUES (${ts('2026-11-10T13:00:00Z')}, ${ts('2026-11-10T14:00:00Z')}, 'mirakc', ${channelId}, 'tuner',
          ${programIdOf(4)}, 'finished')`,
  );
  const [reservation4] = await exec(sql`SELECT max(id) AS id FROM reservations`);
  const r4 = Number(reservation4?.id);
  for (const kind of ['broadcast', 'converted'] as const) {
    await exec(
      media(programIdOf(4), kind, {
        reservationId: r4,
        origin: 'reservation',
        from: '2026-11-10T13:00:00Z',
        to: '2026-11-10T14:00:00Z',
        status: kind === 'broadcast' ? 'recorded' : 'ready',
      }),
    );
  }
  // 6: 記録の番号も予約もない実体
  await exec(program(6, '番号なし', '2026-11-10T15:00:00Z', '2026-11-10T16:00:00Z'));
  await exec(
    media(programIdOf(6), 'converted', {
      from: '2026-11-10T15:00:00Z',
      to: '2026-11-10T16:00:00Z',
    }),
  );

  // 5: すでに上書きされた番組。今の行は11/10 10:00の放送。そこへ、前の放送の録画が3つ（1つ目と2つ目は24時間以内に続く、3つ目は別の日）
  await exec(program(5, '今の放送', '2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z'));
  const p5 = programIdOf(5);
  await exec(
    media(p5, 'broadcast', {
      recorder: REC,
      recordId: 2000,
      from: '2026-11-10T10:00:00Z',
      to: '2026-11-10T11:00:00Z',
    }),
  );
  await exec(
    media(p5, 'broadcast', {
      recorder: REC,
      recordId: 2001,
      from: '2026-10-01T20:00:00Z',
      to: '2026-10-01T20:30:00Z',
    }),
  );
  await exec(
    media(p5, 'converted', {
      recorder: REC,
      recordId: 2001,
      from: '2026-10-01T20:00:00Z',
      to: '2026-10-01T20:30:00Z',
    }),
  );
  await exec(
    media(p5, 'broadcast', {
      recorder: REC,
      recordId: 2002,
      from: '2026-10-01T20:30:00Z',
      to: '2026-10-01T21:00:00Z',
    }),
  );
  await exec(
    media(p5, 'broadcast', {
      recorder: REC,
      recordId: 2003,
      from: '2026-09-01T20:00:00Z',
      to: '2026-09-01T21:00:00Z',
      status: 'overwritten',
    }),
  );
  await exec(sql`INSERT INTO keeps (program_id, user_id) VALUES (${p5}, ${userId})`);
  await exec(
    sql`INSERT INTO watch_states (user_id, program_id, position_ms) VALUES (${userId}, ${p5}, 12345)`,
  );
  // 10/01の放送のときの予約（終わって取り込み済み）
  await exec(
    sql`INSERT INTO reservations (start_at, end_at, backend, channel_id, mode, program_id, status)
        VALUES (${ts('2026-10-01T20:00:00Z')}, ${ts('2026-10-01T21:00:00Z')}, 'mirakc', ${channelId}, 'tuner',
          ${p5}, 'finished')`,
  );
  // 2001の変換済みのジョブ
  await exec(
    sql`INSERT INTO jobs (kind, program_id, media_id, queue, bullmq_job_id)
        SELECT 'convert', ${p5}, id, 'convert', 'job-1' FROM program_media
        WHERE kind = 'converted' AND mirakc_record_id = 2001`,
  );

  // CM解析：記録1000に1つ、記録の実体がない（9999）ものが1つ
  await exec(
    sql`INSERT INTO cm_logos (source_recorder, channel_id, version, source_record_id, status)
        VALUES (${REC}, ${channelId}, 1, 1000, 'retired') RETURNING id`,
  );
  await exec(
    sql`INSERT INTO cm_analyses (mirakc_recorder, mirakc_record_id, program_id, logo_id, status, method_version)
        SELECT ${REC}::text, 1000, ${programIdOf(1)}::bigint, id, 'done', 1 FROM cm_logos`,
  );
  await exec(
    sql`INSERT INTO cm_analyses (mirakc_recorder, mirakc_record_id, program_id, logo_id, status, method_version)
        SELECT ${REC}::text, 9999, ${programIdOf(1)}::bigint, id, 'done', 1 FROM cm_logos`,
  );
  await exec(
    sql`INSERT INTO cm_analyses (mirakc_recorder, mirakc_record_id, program_id, logo_id, status, method_version)
        SELECT ${REC}::text, 2001, ${p5}::bigint, id, 'done', 1 FROM cm_logos`,
  );
  return { channelId, userId };
}

describe('マイグレーション0032', () => {
  it('今の形の行を、番組の番号を変えずに新しい形へ移し、上書きされた番組を分ける', async () => {
    const { db } = handle;
    const { userId } = await seedOldShape();
    const p5 = programIdOf(5);
    const originalIds = (
      await db.execute<{ id: string }>(sql`SELECT id FROM programs ORDER BY id`)
    ).map((row) => Number(row.id));
    expect(originalIds).toHaveLength(6);

    // 当てる前に、docs/design/program-identity.md §6.5のSQLで上書きの跡を数える（番組5の1件）
    const before = await db.execute<{ count: string }>(sql.raw(COUNT_OVERWRITTEN_PROGRAMS_SQL));
    expect(Number(before[0]?.count)).toBe(1);

    await runMigrationsThrough(db, LAST);

    // 今の番組の番号は変わらず、放送の番号が入る。分けた番組が3つ（2つの塊 + ...）ではなく、塊の数だけ増える
    const programs = await db.execute<{
      id: string;
      mirakc_program_id: string;
      name: string;
      start_at: string | Date;
      end_at: string | Date;
      channel_id: string;
    }>(
      sql`SELECT id, mirakc_program_id, name, start_at, end_at, channel_id FROM programs ORDER BY id`,
    );
    const originals = programs.filter((row) => originalIds.includes(Number(row.id)));
    expect(originals.map((row) => Number(row.id))).toEqual(originalIds);
    for (const row of originals) expect(Number(row.mirakc_program_id)).toBe(Number(row.id));
    const created = programs.filter((row) => !originalIds.includes(Number(row.id)));
    // 10/01 20:00〜21:00（2つの録画が続く）と、09/01の2つ
    expect(created).toHaveLength(2);
    for (const row of created) {
      expect(Number(row.id)).toBeLessThan(10 ** 6); // 連番
      expect(Number(row.mirakc_program_id)).toBe(p5);
      expect(row.name).toBe('(番組名なし)');
    }
    const byStart = [...created].sort(
      (a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime(),
    );
    expect(new Date(byStart[0]?.start_at ?? 0).toISOString()).toBe('2026-09-01T20:00:00.000Z');
    expect(new Date(byStart[0]?.end_at ?? 0).toISOString()).toBe('2026-09-01T21:00:00.000Z');
    expect(new Date(byStart[1]?.start_at ?? 0).toISOString()).toBe('2026-10-01T20:00:00.000Z');
    expect(new Date(byStart[1]?.end_at ?? 0).toISOString()).toBe('2026-10-01T21:00:00.000Z');
    const septemberId = Number(byStart[0]?.id);
    const octoberId = Number(byStart[1]?.id);

    // 録画の数：1(1) + 2(1) + 3(2) + 4(1) + 6(1) + 5(今の1 + 10/01の2 + 09/01の1) = 10
    const recordings = await db.execute<{
      id: string;
      program_id: string;
      origin: string;
      mirakc_record_id: string | null;
      reservation_id: string | null;
    }>(sql`SELECT id, program_id, origin, mirakc_record_id, reservation_id FROM recordings`);
    expect(recordings).toHaveLength(10);

    // 空の録画の番号がない。DRと変換済みは同じ録画
    const empty = await db.execute<{ count: string }>(
      sql`SELECT count(*) FROM program_media WHERE recording_id IS NULL`,
    );
    expect(Number(empty[0]?.count)).toBe(0);
    const pairs = await db.execute<{ recording_id: string; kinds: string }>(
      sql`SELECT recording_id, string_agg(kind, ',' ORDER BY kind) AS kinds FROM program_media
          WHERE program_id IN (${programIdOf(2)}, ${programIdOf(4)}) GROUP BY recording_id`,
    );
    expect(pairs.map((row) => row.kinds)).toEqual(['broadcast,converted', 'broadcast,converted']);
    // 分かれた録画は、同じ番組に2つの録画
    const split = recordings.filter((row) => Number(row.program_id) === programIdOf(3));
    expect(split).toHaveLength(2);
    // 予約で録った録画は予約の番号を持ち、origin = reservation
    const reserved = recordings.find((row) => Number(row.program_id) === programIdOf(4));
    expect(reserved?.origin).toBe('reservation');
    expect(reserved?.reservation_id).not.toBeNull();
    // 全録の録画は記録の番号を持つ
    expect(recordings.filter((row) => row.mirakc_record_id !== null)).toHaveLength(8);

    // 分けた番組に、録画・実体・残す・続きの位置・予約・ジョブ・CM解析が移る
    const movedMedia = await db.execute<{ program_id: string; mirakc_record_id: string }>(
      sql`SELECT program_id, mirakc_record_id FROM program_media WHERE mirakc_record_id BETWEEN 2001 AND 2003 ORDER BY id`,
    );
    for (const row of movedMedia) {
      const expected = Number(row.mirakc_record_id) === 2003 ? septemberId : octoberId;
      expect(Number(row.program_id)).toBe(expected);
    }
    const today = await db.execute<{ program_id: string }>(
      sql`SELECT program_id FROM program_media WHERE mirakc_record_id = 2000`,
    );
    expect(Number(today[0]?.program_id)).toBe(p5);
    // 録画の program_id は実体と同じ
    const mismatch = await db.execute<{ count: string }>(
      sql`SELECT count(*) FROM program_media m JOIN recordings r ON r.id = m.recording_id WHERE r.program_id <> m.program_id`,
    );
    expect(Number(mismatch[0]?.count)).toBe(0);

    const keeps = await db.execute<{ program_id: string; user_id: string }>(
      sql`SELECT program_id, user_id FROM keeps ORDER BY program_id`,
    );
    expect(keeps.map((row) => Number(row.program_id)).sort()).toEqual(
      [septemberId, octoberId].sort(),
    );
    expect(keeps.every((row) => Number(row.user_id) === userId)).toBe(true);
    const watches = await db.execute<{ program_id: string; position_ms: number }>(
      sql`SELECT program_id, position_ms FROM watch_states ORDER BY program_id`,
    );
    expect(watches.map((row) => Number(row.program_id)).sort()).toEqual(
      [septemberId, octoberId].sort(),
    );
    expect(watches.every((row) => row.position_ms === 12345)).toBe(true);

    const oldReservation = await db.execute<{ program_id: string }>(
      sql`SELECT program_id FROM reservations WHERE start_at = ${ts('2026-10-01T20:00:00Z')}`,
    );
    expect(Number(oldReservation[0]?.program_id)).toBe(octoberId);
    const keptReservation = await db.execute<{ program_id: string }>(
      sql`SELECT program_id FROM reservations WHERE start_at = ${ts('2026-11-10T13:00:00Z')}`,
    );
    expect(Number(keptReservation[0]?.program_id)).toBe(programIdOf(4));

    const job = await db.execute<{ program_id: string }>(sql`SELECT program_id FROM jobs`);
    expect(Number(job[0]?.program_id)).toBe(octoberId);

    // CM解析：記録1000と2001は録画に結ばれ、記録の実体がない行は消える。分けた録画の解析は新しい番組を指す
    const analyses = await db.execute<{
      mirakc_record_id: string;
      recording_id: string | null;
      program_id: string;
    }>(sql`SELECT mirakc_record_id, recording_id, program_id FROM cm_analyses ORDER BY id`);
    expect(analyses.map((row) => Number(row.mirakc_record_id))).toEqual([1000, 2001]);
    expect(analyses.every((row) => row.recording_id !== null)).toBe(true);
    expect(Number(analyses[1]?.program_id)).toBe(octoberId);

    // 上書きの跡を数えると、もう0（分けたあと）
    const after = await db.execute<{ count: string }>(sql.raw(COUNT_OVERWRITTEN_PROGRAMS_SQL));
    expect(Number(after[0]?.count)).toBe(0);

    // 連番は古いworkerの指定した番号とぶつからず、explicitなidでの挿入も通る（古いworkerの書き方）
    await db.execute(
      sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
          VALUES (${programIdOf(77)}, ${programIdOf(77)}, (SELECT id FROM channels LIMIT 1), 77, now(), now(), 0, '古いworker')`,
    );
    const next = await db.execute<{ id: string }>(
      sql`INSERT INTO programs (mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
          VALUES (${programIdOf(78)}, (SELECT id FROM channels LIMIT 1), 78, now(), now(), 0, '連番') RETURNING id`,
    );
    expect(Number(next[0]?.id)).toBeLessThan(10 ** 6);
  });

  it('一時表を残さない', async () => {
    const left = await handle.db.execute<{ count: string }>(
      sql`SELECT count(*) FROM pg_class WHERE relname IN ('_media_rkey', '_rec_new', '_split', '_cluster', '_moved', '_earlier')`,
    );
    expect(Number(left[0]?.count)).toBe(0);
  });
});
