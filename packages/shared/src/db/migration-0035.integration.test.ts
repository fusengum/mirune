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
 * マイグレーション0035：番組の番号の移行の2つ目（docs/design/program-identity.md §6.2）。DBは変えない空の移行で、
 * schemaから古い列の定義を外した。0034まで当てたDBに、古い列を埋めた行（ひとつ前のバージョンが書いた形）を入れ、
 * 0035を当てて確かめる：行の数が変わらない、古い列はDBに残る、schemaの全列を読む書き方（引数なしのselect、
 * getTableColumns、returning）が古い列を含まずに通る、新しいコードの書き方（古い列を書かない挿入）が通る。
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const LAST = '0035_program_identity_stage5b';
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

describe('マイグレーション0035', () => {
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

    // 古い列はDBに残る（ひとつ前のバージョンのコードが更新の間に動くため。消すのは0036）
    const legacy = await exec(
      sql`SELECT count(*) AS n FROM information_schema.columns
          WHERE (table_name, column_name) IN (
            ('program_media', 'mirakc_recorder'), ('program_media', 'mirakc_record_id'), ('program_media', 'origin'),
            ('program_media', 'reservation_id'), ('cm_analyses', 'mirakc_recorder'), ('cm_analyses', 'mirakc_record_id'),
            ('cm_analyses', 'program_id'), ('cm_logos', 'source_recorder'), ('cm_logos', 'source_record_id'))`,
    );
    expect(Number(legacy[0]?.n)).toBe(9);

    // 0035より後に足した列は、古い列を残したまま足しておく（0058：source_scrambled、0061：store_copy、0066：fallback_copy_at）。足したら、ここにも足す
    await exec(sql`ALTER TABLE program_media ADD COLUMN source_scrambled integer`);
    // 0061：store_copy
    await exec(sql`ALTER TABLE program_media ADD COLUMN store_copy text`);
    // 0066：fallback_copy_at
    await exec(sql`ALTER TABLE program_media ADD COLUMN fallback_copy_at timestamptz`);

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
