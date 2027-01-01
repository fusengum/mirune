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

/*
 * マイグレーション0034：番組の番号の移行の1つ目（docs/design/program-identity.md §6.2）。
 * 0033まで当てた「今の形」の行を作り、0034を当てて確かめる。確かめること：行の数が変わらない、新しい列（番組の放送の番号、
 * 実体と解析の録画の番号）がnot nullで空を入れられない、古い列は残り（ひとつ前のバージョンが書き続ける）、
 * 実体の古いoriginがnull可で既定値もない（新しいコードは書かない）、ひとつ前のバージョンの書き方（番組の番号を指定して入れる）が
 * まだ通る。
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const LAST = '0034_program_identity_stage5a';
const REC = 'ch_3273801040';
const NET = 32738;
const SVC = 1040;
const programIdOf = (eventId: number) => NET * 10 ** 10 + SVC * 10 ** 5 + eventId;

let pg: TestService;
let handle: DatabaseHandle;
let tmp: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  // 0034を除いた写しで0033まで当てる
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

describe('マイグレーション0034', () => {
  it('行の数は変わらず、新しい列はnot nullになり、古い列は残る', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);
    const count = async (table: string): Promise<number> =>
      Number((await exec(sql`SELECT count(*) AS n FROM ${sql.identifier(table)}`))[0]?.n);
    const [channel] = await exec(
      sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
          VALUES (${NET}, ${SVC}, ${NET * 100000 + SVC}, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
    );
    const channelId = Number(channel?.id);
    for (const eventId of [1, 2]) {
      await exec(
        sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
            VALUES (${programIdOf(eventId)}, ${programIdOf(eventId)}, ${channelId}, ${eventId},
              '2026-11-10T10:00:00Z'::timestamptz, '2026-11-10T11:00:00Z'::timestamptz, 3600000, ${`番組${eventId}`})`,
      );
    }
    const [r1] = await exec(
      sql`INSERT INTO recordings (program_id, origin, mirakc_recorder, mirakc_record_id)
          VALUES (${programIdOf(1)}, 'timeshift', ${REC}, 1000) RETURNING id`,
    );
    const [r2] = await exec(
      sql`INSERT INTO recordings (program_id, origin, reservation_id)
          VALUES (${programIdOf(2)}, 'reservation', 5) RETURNING id`,
    );
    const recording1 = Number(r1?.id);
    const recording2 = Number(r2?.id);
    // 実体：全録のDRと変換済み、予約のDR（ひとつ前のバージョンは古い列も書く）
    await exec(
      sql`INSERT INTO program_media (program_id, recording_id, kind, status, mirakc_recorder, mirakc_record_id, origin)
          VALUES (${programIdOf(1)}, ${recording1}, 'broadcast', 'available', ${REC}, 1000, 'timeshift'),
                 (${programIdOf(1)}, ${recording1}, 'converted', 'ready', ${REC}, 1000, 'timeshift')`,
    );
    await exec(
      sql`INSERT INTO program_media (program_id, recording_id, kind, status, origin, reservation_id)
          VALUES (${programIdOf(2)}, ${recording2}, 'broadcast', 'recorded', 'reservation', 5)`,
    );
    const [logo] = await exec(
      sql`INSERT INTO cm_logos (channel_id, version, status, source_recording_id, source_recorder, source_record_id)
          VALUES (${channelId}, 1, 'retired', ${recording1}, ${REC}, 1000) RETURNING id`,
    );
    await exec(
      sql`INSERT INTO cm_analyses (recording_id, logo_id, status, method_version, mirakc_recorder, mirakc_record_id, program_id)
          VALUES (${recording1}, ${Number(logo?.id)}, 'done', 1, ${REC}, 1000, ${programIdOf(1)})`,
    );
    const before = {
      programs: await count('programs'),
      recordings: await count('recordings'),
      program_media: await count('program_media'),
      cm_analyses: await count('cm_analyses'),
      cm_logos: await count('cm_logos'),
    };

    await runMigrationsThrough(db, LAST);

    expect({
      programs: await count('programs'),
      recordings: await count('recordings'),
      program_media: await count('program_media'),
      cm_analyses: await count('cm_analyses'),
      cm_logos: await count('cm_logos'),
    }).toEqual(before);

    const columns = await exec(
      sql`SELECT table_name, column_name, is_nullable, column_default FROM information_schema.columns
          WHERE (table_name, column_name) IN (
            ('programs', 'mirakc_program_id'), ('program_media', 'recording_id'), ('cm_analyses', 'recording_id'),
            ('program_media', 'mirakc_recorder'), ('program_media', 'mirakc_record_id'), ('program_media', 'origin'),
            ('program_media', 'reservation_id'), ('cm_analyses', 'mirakc_recorder'), ('cm_analyses', 'mirakc_record_id'),
            ('cm_analyses', 'program_id'), ('cm_logos', 'source_recorder'), ('cm_logos', 'source_record_id'),
            ('cm_logos', 'source_recording_id'))`,
    );
    const column = (table: string, name: string) =>
      columns.find((row) => row.table_name === table && row.column_name === name);
    // 新しい列はnot null
    for (const [table, name] of [
      ['programs', 'mirakc_program_id'],
      ['program_media', 'recording_id'],
      ['cm_analyses', 'recording_id'],
    ] as const) {
      expect(column(table, name)?.is_nullable, `${table}.${name}`).toBe('NO');
    }
    // 古い列は残り、nullを許す（新しいコードは書かない）。実体のoriginは既定値もない
    for (const [table, name] of [
      ['program_media', 'mirakc_recorder'],
      ['program_media', 'mirakc_record_id'],
      ['program_media', 'origin'],
      ['program_media', 'reservation_id'],
      ['cm_analyses', 'mirakc_recorder'],
      ['cm_analyses', 'mirakc_record_id'],
      ['cm_analyses', 'program_id'],
      ['cm_logos', 'source_recorder'],
      ['cm_logos', 'source_record_id'],
      ['cm_logos', 'source_recording_id'],
    ] as const) {
      expect(column(table, name)?.is_nullable, `${table}.${name}`).toBe('YES');
    }
    expect(column('program_media', 'origin')?.column_default).toBeNull();

    // 空は入らない
    await expect(
      exec(
        sql`INSERT INTO programs (channel_id, event_id, start_at, end_at, duration_ms, name)
            VALUES (${channelId}, 3, now(), now(), 1, '放送の番号なし')`,
      ),
    ).rejects.toThrow();
    await expect(
      exec(
        sql`INSERT INTO program_media (program_id, kind, status) VALUES (${programIdOf(1)}, 'broadcast', 'available')`,
      ),
    ).rejects.toThrow();
    await expect(
      exec(
        sql`INSERT INTO cm_analyses (logo_id, status, method_version) VALUES (${Number(logo?.id)}, 'queued', 1)`,
      ),
    ).rejects.toThrow();

    // 新しいコードの書き方：古い列を書かずに入れられる
    await exec(
      sql`INSERT INTO program_media (program_id, recording_id, kind, status)
          VALUES (${programIdOf(2)}, ${recording2}, 'converted', 'queued')`,
    );
    // ひとつ前のバージョンの書き方：番組の番号を指定して入れられる（連番は`by default`のまま）
    await exec(
      sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
          VALUES (${programIdOf(9)}, ${programIdOf(9)}, ${channelId}, 9, now(), now(), 1, '指定して入れる')`,
    );
  });
});
