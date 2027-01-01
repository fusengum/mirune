import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0056：音声の文字起こしの表（docs/design/transcript-search.md §7.4）。
 * 0055まで当てた形のDBに、字幕のある録画と行を入れてから0056を当てる。確かめること：
 * 今ある行の`source`は`caption`になり行は残る、`caption_lines`の外部キーが録画に付き替わって（字幕の行がない録画にも
 * 行を入れられる）録画を消すと行も消える、`recording_captions`を消しても行は消えない、`source`の値の決まり、
 * `recording_transcripts`の一意・状態の決まり・cascade。
 */

const LAST = '0056_transcripts';
const PREVIOUS = '0055_viewer_prefs';
const NET = 32738;
const SVC = 1040;
const programIdOf = (eventId: number) => NET * 10 ** 10 + SVC * 10 ** 5 + eventId;

let pg: TestService;
let handle: DatabaseHandle;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrationsThrough(handle.db, PREVIOUS);
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('マイグレーション0056', () => {
  it('今ある字幕の行はsource = captionで残り、外部キーが録画に付き替わる', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);

    const [channel] = await exec(
      sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
          VALUES (${NET}, ${SVC}, ${NET * 100000 + SVC}, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
    );
    const recordingIds: number[] = [];
    for (const eventId of [1, 2]) {
      await exec(
        sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
            OVERRIDING SYSTEM VALUE VALUES (${programIdOf(eventId)}, ${programIdOf(eventId)}, ${channel?.id}, ${eventId},
              '2026-11-10T10:00:00Z'::timestamptz, '2026-11-10T11:00:00Z'::timestamptz, 3600000, ${`番組${eventId}`})`,
      );
      const [recording] = await exec(
        sql`INSERT INTO recordings (program_id, origin) VALUES (${programIdOf(eventId)}, 'reservation') RETURNING id`,
      );
      recordingIds.push(Number(recording?.id));
    }
    const [first, second] = recordingIds;
    await exec(
      sql`INSERT INTO recording_captions (recording_id, status, method_version) VALUES (${first}, 'done', 1)`,
    );
    await exec(
      sql`INSERT INTO caption_lines (recording_id, start_ms, text) VALUES (${first}, 1000, 'こんにちは'), (${first}, 2000, '字幕')`,
    );

    await runMigrationsThrough(db, LAST);

    // 行は残り、sourceはcaption
    const lines = await exec(sql`SELECT source, norm FROM caption_lines ORDER BY start_ms`);
    expect(lines.map((row) => row.source)).toEqual(['caption', 'caption']);
    expect(lines[0]?.norm).toBe('こんにちは');

    // 字幕の行（recording_captions）がない録画にも、行を入れられる（音声の行）
    await exec(
      sql`INSERT INTO caption_lines (recording_id, source, start_ms, text) VALUES (${second}, 'audio', 500, '音声から')`,
    );
    // sourceの決まり
    await expect(
      exec(
        sql`INSERT INTO caption_lines (recording_id, source, start_ms, text) VALUES (${second}, 'other', 1, 'x')`,
      ),
    ).rejects.toThrow();
    // 録画が無い行は入れられない
    await expect(
      exec(sql`INSERT INTO caption_lines (recording_id, start_ms, text) VALUES (999999, 1, 'x')`),
    ).rejects.toThrow();

    // recording_captionsを消しても、行は消えない（付いているのは録画）
    await exec(sql`DELETE FROM recording_captions WHERE recording_id = ${first}`);
    expect(await exec(sql`SELECT 1 FROM caption_lines WHERE recording_id = ${first}`)).toHaveLength(
      2,
    );

    // 録画を消すと、行も文字起こしの状態も消える
    await exec(
      sql`INSERT INTO recording_transcripts (recording_id, status, method_version) VALUES (${second}, 'queued', 1)`,
    );
    await exec(sql`DELETE FROM recordings WHERE id = ${second}`);
    expect(
      await exec(sql`SELECT 1 FROM caption_lines WHERE recording_id = ${second}`),
    ).toHaveLength(0);
    expect(
      await exec(sql`SELECT 1 FROM recording_transcripts WHERE recording_id = ${second}`),
    ).toHaveLength(0);
  });

  it('recording_transcriptsの既定・状態の決まり・一意', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);
    const [recording] = await exec(
      sql`INSERT INTO recordings (program_id, origin) VALUES (${programIdOf(1)}, 'reservation') RETURNING id`,
    );
    const id = recording?.id;
    await exec(
      sql`INSERT INTO recording_transcripts (recording_id, status, method_version) VALUES (${id}, 'queued', 1)`,
    );
    const [row] = await exec(
      sql`SELECT attempt, progress_ms, line_count, dropped_count, captions_attempt FROM recording_transcripts WHERE recording_id = ${id}`,
    );
    expect(row).toMatchObject({
      attempt: 0,
      progress_ms: 0,
      line_count: 0,
      dropped_count: 0,
      captions_attempt: null,
    });
    await expect(
      exec(sql`UPDATE recording_transcripts SET status = 'running' WHERE recording_id = ${id}`),
    ).rejects.toThrow();
    await expect(
      exec(
        sql`INSERT INTO recording_transcripts (recording_id, status, method_version) VALUES (${id}, 'done', 1)`,
      ),
    ).rejects.toThrow();
  });
});
