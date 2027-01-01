import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KANA_FOLD_FROM, KANA_FOLD_TO, foldKana } from '../domain/kana-fold';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0059：テロップの行のみの索引（小さいかなと大きいかなを同じとみなす。docs/design/transcript-search.md §8.12）。
 * 確かめること：索引がテロップの行のみ（部分索引）で、式の対応表がTSのKANA_FOLD_*と同じ（SQLとTSで食い違わない）。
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

describe('マイグレーション0059', () => {
  it('テロップの行のみの索引で、式の対応表がTSと同じ', async () => {
    const [row] = await handle.db.execute<{ def: string }>(
      sql`SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'caption_lines_telop_fold_trgm_idx'`,
    );
    expect(row?.def).toContain(`'${KANA_FOLD_FROM}'`);
    expect(row?.def).toContain(`'${KANA_FOLD_TO}'`);
    expect(row?.def).toContain("source = 'telop'");
  });

  it('translateの結果がfoldKanaと同じ（1文字ずつ）', async () => {
    const chars = [...Array.from(KANA_FOLD_FROM), ...Array.from(KANA_FOLD_TO), 'か', 'ガ', '野'];
    const rows = await handle.db.execute<{ c: string; f: string }>(
      sql`SELECT c, translate(c, ${KANA_FOLD_FROM}, ${KANA_FOLD_TO}) AS f FROM jsonb_array_elements_text(${JSON.stringify(chars)}::jsonb) WITH ORDINALITY AS t(c, n) ORDER BY n`,
    );
    expect(rows.map((r) => r.f)).toEqual(chars.map(foldKana));
  });
});
