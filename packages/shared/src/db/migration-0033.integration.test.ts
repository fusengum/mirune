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
 * マイグレーション0033：CMのロゴ（cm_logos）の元の録画を、録画の番号（recordings.id）で指す
 * （docs/design/cm-detection.md §4.28、program-identity.md §9）。
 * 0032までを当てた「今の形」の行を作り、0033を当てて確かめる。確かめること：
 * 元の録画の番号が埋まる、確かめの項目に録画の番号が入る（引けない項目はそのまま）、
 * 当たる録画のない行は消える（使用中・使い終わったロゴは、ロゴのデータがあるので残る）、
 * 記録の番号の列がnull可になる。
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const LAST = '0033_cm_logos_recording_id';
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
  // 0033を除いた写しで0032まで当てる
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

describe('マイグレーション0033', () => {
  it('ロゴの元の録画と確かめの項目に録画の番号が入り、引けない行の扱いは決まりどおり', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);
    const [channel] = await exec(
      sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
          VALUES (${NET}, ${SVC}, ${NET * 100000 + SVC}, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
    );
    const channelId = Number(channel?.id);
    // 番組と録画（記録の番号 1000、1001 は録画に結ばれている。2000 は録画がない）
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
      sql`INSERT INTO recordings (program_id, origin, mirakc_recorder, mirakc_record_id)
          VALUES (${programIdOf(2)}, 'timeshift', ${REC}, 1001) RETURNING id`,
    );
    const recording1 = Number(r1?.id);
    const recording2 = Number(r2?.id);

    const checks = (items: unknown[]) => JSON.stringify(items);
    const logo = (
      version: number,
      status: string,
      recordId: number,
      items: unknown[] | null,
    ): ReturnType<typeof sql> =>
      sql`INSERT INTO cm_logos (channel_id, version, status, source_recorder, source_record_id, checks)
          VALUES (${channelId}, ${version}, ${status}, ${REC}, ${recordId},
            ${items === null ? null : checks(items)}::jsonb)`;
    // 1：使い終わった。元の録画が引ける。確かめは引ける項目と引けない項目と、すでに録画の番号がある項目
    await exec(
      logo(1, 'retired', 1000, [
        { recorder: REC, recordId: 1000, programId: null, source: true },
        { recorder: REC, recordId: 1001, programId: null, source: false },
        { recorder: REC, recordId: 2000, programId: null, source: false },
        { recordingId: 777, recorder: REC, recordId: 1001, programId: null, source: false },
      ]),
    );
    // 2：失敗。元の録画が引けない → 消える
    await exec(logo(2, 'failed', 2000, null));
    // 3：使い終わった。元の録画が引けない → ロゴのデータがあるので残る（元の録画の番号は空）
    await exec(logo(3, 'retired', 2001, []));
    // 4：確かめ済み。元の録画が引けない → 消える
    await exec(logo(4, 'ready', 2002, []));
    // 5：下書き。元の録画が引ける。確かめはまだない
    await exec(logo(5, 'draft', 1001, null));
    // 6：使い終わった。元の録画が引け、確かめは空の配列
    await exec(logo(6, 'retired', 1000, []));

    await runMigrationsThrough(db, LAST);

    const rows = await exec(
      sql`SELECT version, status, source_recording_id, source_recorder, source_record_id, checks
          FROM cm_logos ORDER BY version`,
    );
    // 空が残るのは、引けない使い終わったロゴだけ
    expect(rows.map((row) => row.version)).toEqual([1, 3, 5, 6]);
    const by = (version: number) => rows.find((row) => row.version === version);
    expect(Number(by(1)?.source_recording_id)).toBe(recording1);
    expect(Number(by(5)?.source_recording_id)).toBe(recording2);
    expect(Number(by(6)?.source_recording_id)).toBe(recording1);
    expect(by(3)?.source_recording_id).toBeNull();
    // 記録の番号はそのまま残る
    expect(by(1)?.source_record_id).toBe('1000');
    // 確かめの項目：引けるものに録画の番号が入り、引けないものと、すでにあるものはそのまま
    expect(by(1)?.checks).toEqual([
      { recordingId: recording1, recorder: REC, recordId: 1000, programId: null, source: true },
      { recordingId: recording2, recorder: REC, recordId: 1001, programId: null, source: false },
      { recorder: REC, recordId: 2000, programId: null, source: false },
      { recordingId: 777, recorder: REC, recordId: 1001, programId: null, source: false },
    ]);
    expect(by(6)?.checks).toEqual([]);
    expect(by(5)?.checks).toBeNull();

    // 記録の番号の列はnull可（予約で録った録画から作ったロゴでは空にする）
    await exec(
      sql`INSERT INTO cm_logos (channel_id, version, status, source_recording_id)
          VALUES (${channelId}, 7, 'retired', ${recording1})`,
    );
    // 録画の番号の参照が壊れた値は入らない
    await expect(
      exec(
        sql`INSERT INTO cm_logos (channel_id, version, status, source_recording_id)
            VALUES (${channelId}, 8, 'retired', 999999)`,
      ),
    ).rejects.toThrow();
  });
});
