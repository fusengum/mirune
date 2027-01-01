import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TELOP_CHAR_FOLD_FROM,
  TELOP_CHAR_FOLD_TO,
  foldTelopChars,
} from '../domain/telop-char-fold';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0077：書いてあるテロップの行の、日本の字でない字を日本の字にそろえる（docs/design/transcript-search.md §8.13）。
 * 確かめること：SQLの対応表がTSの表と同じ、テロップの行のみ変わり、結果がfoldTelopCharsと同じ。字幕・音声の行は変えない。
 */

let pg: TestService;
let handle: DatabaseHandle;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrationsThrough(handle.db, '0076_drop_unused_columns');
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('マイグレーション0077', () => {
  it('SQLの対応表はTSの表と同じ', () => {
    const text = readFileSync(
      new URL('./migrations/0077_telop_char_fold.sql', import.meta.url),
      'utf8',
    );
    expect(text).toContain(`translate("text", '${TELOP_CHAR_FOLD_FROM}', '${TELOP_CHAR_FOLD_TO}')`);
  });

  it('テロップの行のみ、foldTelopCharsと同じにそろえる', async () => {
    const { db } = handle;
    await db.execute(sql`
      insert into channels (network_id, service_id, mirakc_service_id, name, type, channel, transport_group)
      values (32738, 1040, 3273801040, '局', 'GR', '25', 'GR25')`);
    await db.execute(sql`
      insert into programs (mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
      select 1, c.id, 1, now(), now() + interval '1 hour', 3600000, '番組' from channels c`);
    const [rec] = await db.execute<{ id: string }>(sql`
      insert into recordings (program_id, origin, mirakc_recorder, mirakc_record_id)
      select id, 'timeshift', 'ch_1', 1 from programs returning id`);
    const recordingId = Number(rec?.id);
    const telops = ['败北', '好評発壳中', '東京·渋谷', '每週土曜', '日本の字はそのまま'];
    await db.execute(sql`
      insert into caption_lines (recording_id, source, start_ms, text)
      select ${recordingId}, 'telop', n * 1000, t
      from jsonb_array_elements_text(${JSON.stringify(telops)}::jsonb) with ordinality as x(t, n)`);
    await db.execute(sql`
      insert into caption_lines (recording_id, source, start_ms, text)
      values (${recordingId}, 'caption', 0, '败北'), (${recordingId}, 'audio', 0, '每週')`);

    await runMigrationsThrough(db, '0077_telop_char_fold');

    const rows = await db.execute<{ source: string; text: string }>(sql`
      select source, text from caption_lines order by source, start_ms`);
    expect(rows.filter((r) => r.source === 'telop').map((r) => r.text)).toEqual(
      telops.map(foldTelopChars),
    );
    expect(rows.filter((r) => r.source !== 'telop').map((r) => r.text)).toEqual(['每週', '败北']);
    const [norm] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from caption_lines where source = 'telop' and norm like '%敗北%'`);
    expect(norm?.n).toBe(1);
  });
});
