import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTableColumns, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrations } from './migrate';
import { runMigrationsThrough } from './migration-test-helpers';
import { cmAnalyses, cmLogos, programMedia } from './schema';

/*
 * マイグレーション0036：番組の番号の移行の3つ目（docs/design/program-identity.md §6.2）。古い列・索引・一意の決まりを消し、
 * programs.idの連番をalwaysにする。0035まで当てたDBに、古い列を埋めた行（ひとつ前のバージョンが書いた形）を入れ、
 * 0036を当てて確かめる：行の数と番号が変わらない、古い列・索引・一意の決まりがない、schemaの全列を読む書き方が通る、
 * 古い列を書かない挿入（ひとつ前のバージョンのコードの形）が通る、idを明示した挿入は失敗する（OVERRIDING SYSTEM VALUEなら通る）。
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const LAST = '0036_program_identity_stage5c';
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
  // 0036を除いた写しで0035まで当てる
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

describe('マイグレーション0036', () => {
  it('行の数は変わらず、古い列はDBに残り、schemaの全列の読みと新しい書き方が通る', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);
    const count = async (table: string): Promise<number> =>
      Number((await exec(sql`SELECT count(*) AS n FROM ${sql.identifier(table)}`))[0]?.n);
    const [channel] = await exec(
      sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
          VALUES (${NET}, ${SVC}, ${NET * 100000 + SVC}, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
    );
    const channelId = Number(channel?.id);
    await exec(
      sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
          VALUES (${programIdOf(1)}, ${programIdOf(1)}, ${channelId}, 1,
            '2026-11-10T10:00:00Z'::timestamptz, '2026-11-10T11:00:00Z'::timestamptz, 3600000, '番組1')`,
    );
    const [r1] = await exec(
      sql`INSERT INTO recordings (program_id, origin, mirakc_recorder, mirakc_record_id)
          VALUES (${programIdOf(1)}, 'timeshift', ${REC}, 1000) RETURNING id`,
    );
    const recording = Number(r1?.id);
    await exec(
      sql`INSERT INTO program_media (program_id, recording_id, kind, status, mirakc_recorder, mirakc_record_id, origin)
          VALUES (${programIdOf(1)}, ${recording}, 'broadcast', 'available', ${REC}, 1000, 'timeshift')`,
    );
    const [logo] = await exec(
      sql`INSERT INTO cm_logos (channel_id, version, status, source_recording_id, source_recorder, source_record_id)
          VALUES (${channelId}, 1, 'retired', ${recording}, ${REC}, 1000) RETURNING id`,
    );
    const logoId = Number(logo?.id);
    await exec(
      sql`INSERT INTO cm_analyses (recording_id, logo_id, status, method_version, mirakc_recorder, mirakc_record_id, program_id)
          VALUES (${recording}, ${logoId}, 'done', 1, ${REC}, 1000, ${programIdOf(1)})`,
    );
    const tables = ['programs', 'recordings', 'program_media', 'cm_analyses', 'cm_logos'];
    const counts = async () => Promise.all(tables.map(count));
    const before = await counts();

    await runMigrationsThrough(db, LAST);
    expect(await counts()).toEqual(before);

    // 古い列・索引・一意の決まりは消える（cm_logos.source_recording_idは残る）
    const legacy = await exec(
      sql`SELECT count(*) AS n FROM information_schema.columns
          WHERE (table_name, column_name) IN (
            ('program_media', 'mirakc_recorder'), ('program_media', 'mirakc_record_id'), ('program_media', 'origin'),
            ('program_media', 'reservation_id'), ('cm_analyses', 'mirakc_recorder'), ('cm_analyses', 'mirakc_record_id'),
            ('cm_analyses', 'program_id'), ('cm_logos', 'source_recorder'), ('cm_logos', 'source_record_id'))`,
    );
    expect(Number(legacy[0]?.n)).toBe(0);
    const remains = await exec(
      sql`SELECT count(*) AS n FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
          WHERE ns.nspname = 'public' AND c.relname IN (
            'program_media_broadcast_record_unique', 'program_media_converted_record_unique',
            'program_media_reservation_id_idx', 'cm_analyses_program_id_idx', 'cm_analyses_record_logo_unique')
          UNION ALL
          SELECT count(*) FROM pg_constraint WHERE conname IN (
            'program_media_origin_check', 'cm_analyses_record_logo_unique', 'cm_analyses_program_id_programs_id_fk')`,
    );
    expect(remains.map((row) => Number(row.n))).toEqual([0, 0]);
    const keptColumn = await exec(
      sql`SELECT count(*) AS n FROM information_schema.columns
          WHERE table_name = 'cm_logos' AND column_name = 'source_recording_id' AND is_nullable = 'YES'`,
    );
    expect(Number(keptColumn[0]?.n)).toBe(1);
    // 残る一意の決まり（録画と種類、録画とロゴ）は効く
    await expect(
      exec(
        sql`INSERT INTO program_media (program_id, recording_id, kind, status)
            VALUES (${programIdOf(1)}, ${recording}, 'broadcast', 'available')`,
      ),
    ).rejects.toThrow();

    // 番組の番号：今ある行は変わらない。idを明示した挿入は失敗し、OVERRIDING SYSTEM VALUEなら通る。指定しない挿入は連番を振る
    const [kept] = await exec(sql`SELECT id FROM programs`);
    expect(Number(kept?.id)).toBe(programIdOf(1));
    await expect(
      exec(
        sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
            VALUES (${programIdOf(2)}, ${programIdOf(2)}, ${channelId}, 2,
              '2026-11-10T12:00:00Z'::timestamptz, '2026-11-10T13:00:00Z'::timestamptz, 3600000, '番組2')`,
      ),
    ).rejects.toThrow();
    await exec(
      sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
          OVERRIDING SYSTEM VALUE
          VALUES (${programIdOf(3)}, ${programIdOf(3)}, ${channelId}, 3,
            '2026-11-10T14:00:00Z'::timestamptz, '2026-11-10T15:00:00Z'::timestamptz, 3600000, '番組3')`,
    );
    const [auto] = await exec(
      sql`INSERT INTO programs (mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
          VALUES (${programIdOf(4)}, ${channelId}, 4,
            '2026-11-10T16:00:00Z'::timestamptz, '2026-11-10T17:00:00Z'::timestamptz, 3600000, '番組4')
          RETURNING id`,
    );
    expect(Number(auto?.id)).toBeLessThan(programIdOf(1));
    await exec(sql`DELETE FROM programs WHERE id <> ${programIdOf(1)}`);

    // 0036より後に列が足されても今のschemaで読めるよう、残りのマイグレーションも当ててから読む
    await runMigrations(db, migrationsFolder);

    // schemaの全列を読む書き方が通り、古い列の定義を含まない
    for (const table of [programMedia, cmAnalyses, cmLogos]) {
      expect(Object.keys(getTableColumns(table)).filter((key) => key.startsWith('legacy'))).toEqual(
        [],
      );
      expect((await db.select().from(table)).length).toBe(1);
    }

    // 新しいコードの書き方：古い列を書かずに入れ、全列をreturningで読める
    const [media] = await db
      .insert(programMedia)
      .values({
        programId: programIdOf(1),
        recordingId: recording,
        kind: 'converted',
        status: 'queued',
      })
      .returning();
    expect(media?.recordingId).toBe(recording);
    const [logo2] = await exec(
      sql`INSERT INTO cm_logos (channel_id, version, status) VALUES (${channelId}, 2, 'retired') RETURNING id`,
    );
    const logo2Id = Number(logo2?.id);
    const [analysis] = await db
      .insert(cmAnalyses)
      .values({ recordingId: recording, logoId: logo2Id, status: 'queued', methodVersion: 2 })
      .returning();
    expect(analysis?.logoId).toBe(logo2Id);
  });
});
