import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0057：テロップの読み取りの表（docs/design/transcript-search.md §8.5）。
 * 確かめること：既定、状態の決まり、1録画1行、録画を消すと状態もテロップの行（caption_lines）も消える、
 * 読んだ実体を消しても行は残って実体の欄だけ空になる（set null）。
 */

const LAST = '0057_telops';
const NET = 32738;
const SVC = 1040;
const programIdOf = (eventId: number) => NET * 10 ** 10 + SVC * 10 ** 5 + eventId;

let pg: TestService;
let handle: DatabaseHandle;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrationsThrough(handle.db, LAST);
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('マイグレーション0057', () => {
  it('既定・状態の決まり・一意。録画を消すと、状態とテロップの行が消える', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);

    const [channel] = await exec(
      sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
          VALUES (${NET}, ${SVC}, ${NET * 100000 + SVC}, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
    );
    await exec(
      sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
          OVERRIDING SYSTEM VALUE VALUES (${programIdOf(1)}, ${programIdOf(1)}, ${channel?.id}, 1,
            '2026-11-10T10:00:00Z'::timestamptz, '2026-11-10T11:00:00Z'::timestamptz, 3600000, '番組')`,
    );
    const [recording] = await exec(
      sql`INSERT INTO recordings (program_id, origin) VALUES (${programIdOf(1)}, 'reservation') RETURNING id`,
    );
    const id = recording?.id;

    await exec(
      sql`INSERT INTO recording_telops (recording_id, status, method_version) VALUES (${id}, 'queued', 1)`,
    );
    const [row] = await exec(
      sql`SELECT attempt, progress_ms, line_count, origin_pts, source_media_id FROM recording_telops WHERE recording_id = ${id}`,
    );
    expect(row).toMatchObject({
      attempt: 0,
      progress_ms: 0,
      line_count: 0,
      origin_pts: null,
      source_media_id: null,
    });
    await expect(
      exec(sql`UPDATE recording_telops SET status = 'running' WHERE recording_id = ${id}`),
    ).rejects.toThrow();
    await expect(
      exec(
        sql`INSERT INTO recording_telops (recording_id, status, method_version) VALUES (${id}, 'done', 1)`,
      ),
    ).rejects.toThrow();
    await expect(
      exec(
        sql`INSERT INTO recording_telops (recording_id, status, method_version) VALUES (999999, 'queued', 1)`,
      ),
    ).rejects.toThrow();

    // テロップの行は、録画に付く（字幕・音声の状態の表がなくても持てる）
    await exec(
      sql`INSERT INTO caption_lines (recording_id, source, start_ms, text) VALUES (${id}, 'telop', 3000, 'テロップ')`,
    );
    await exec(sql`DELETE FROM recordings WHERE id = ${id}`);
    expect(await exec(sql`SELECT 1 FROM recording_telops WHERE recording_id = ${id}`)).toHaveLength(
      0,
    );
    expect(await exec(sql`SELECT 1 FROM caption_lines WHERE recording_id = ${id}`)).toHaveLength(0);
  });

  it('読んだ実体を消しても状態は残り、実体の欄だけ空になる', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);
    const [recording] = await exec(
      sql`INSERT INTO recordings (program_id, origin) VALUES (${programIdOf(1)}, 'reservation') RETURNING id`,
    );
    const [media] = await exec(
      sql`INSERT INTO program_media (program_id, recording_id, kind, status)
          VALUES (${programIdOf(1)}, ${recording?.id}, 'converted', 'ready') RETURNING id`,
    );
    await exec(
      sql`INSERT INTO recording_telops (recording_id, status, method_version, source_media_id)
          VALUES (${recording?.id}, 'done', 1, ${media?.id})`,
    );
    await exec(sql`DELETE FROM program_media WHERE id = ${media?.id}`);
    const [row] = await exec(
      sql`SELECT status, source_media_id FROM recording_telops WHERE recording_id = ${recording?.id}`,
    );
    expect(row).toMatchObject({ status: 'done', source_media_id: null });
  });
});
