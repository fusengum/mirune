import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0060：このマシンのチューナーの受信コマンドを、機種の表の型どおりのものだけmirune-tuneの形にする
 * （docs/design/isdb-scanner.md §6）。手入力のものと、ネットワーク越しのマシンは変えない。
 */

let pg: TestService;
let handle: DatabaseHandle;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrationsThrough(handle.db, '0059_telop_kana_fold');
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('マイグレーション0060', () => {
  it('型どおりのrecdvb・recpt1だけを書き換え、手入力とネットワーク越しは変えない', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);
    const [local] = await exec(
      sql`INSERT INTO tuner_hosts (name, kind) VALUES ('local', 'local') RETURNING id`,
    );
    const [remote] = await exec(
      sql`INSERT INTO tuner_hosts (name, kind, base_url) VALUES ('r', 'mirakc', 'http://192.0.2.10:40772') RETURNING id`,
    );
    const rows: [number, string, string][] = [
      [local?.id as number, 'dvb', 'recdvb --dev 3 {{{channel}}} {{{duration}}} -'],
      [local?.id as number, 'pt3', 'recpt1 --device /dev/pt3video2 {{{channel}}} {{{duration}}} -'],
      [
        local?.id as number,
        'mlt',
        'recpt1 --device /dev/pxmlt8video7 {{{channel}}} {{{duration}}} -',
      ],
      [local?.id as number, 'hand1', 'recdvb --dev 1 {{{channel}}} {{{duration}}} - ; id'],
      [local?.id as number, 'hand2', 'recpt1 --device /dev/other0 {{{channel}}} {{{duration}}} -'],
      [local?.id as number, 'hand3', 'my-tuner {{{channel}}}'],
      [remote?.id as number, 'rem', 'recdvb --dev 1 {{{channel}}} {{{duration}}} -'],
    ];
    for (const [hostId, name, command] of rows) {
      await exec(
        sql`INSERT INTO tuners (host_id, name, band, command) VALUES (${hostId}, ${name}, 'gr', ${command})`,
      );
    }
    await runMigrationsThrough(db, '0060_tuner_command_mirune_tune');
    const result = await exec(sql`SELECT name, command FROM tuners ORDER BY id`);
    expect(Object.fromEntries(result.map((r) => [r.name, r.command]))).toEqual({
      dvb: 'mirune-tune /dev/dvb/adapter3/frontend0 {{{channel_type}}} {{{channel}}}',
      pt3: 'mirune-tune /dev/pt3video2 {{{channel_type}}} {{{channel}}}',
      mlt: 'mirune-tune /dev/pxmlt8video7 {{{channel_type}}} {{{channel}}}',
      hand1: 'recdvb --dev 1 {{{channel}}} {{{duration}}} - ; id',
      hand2: 'recpt1 --device /dev/other0 {{{channel}}} {{{duration}}} -',
      hand3: 'my-tuner {{{channel}}}',
      rem: 'recdvb --dev 1 {{{channel}}} {{{duration}}} -',
    });
  });
});
