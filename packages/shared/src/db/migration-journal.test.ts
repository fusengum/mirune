import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * drizzleは、記録した最後のマイグレーションの時刻（when）より後のものだけを適用する。時刻が前後すると、新しい
 * マイグレーションが黙って飛ばされる（列が足されないままになる）
 */
const journal = JSON.parse(
  readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url), 'utf8'),
) as { entries: { idx: number; tag: string; when: number }[] };

describe('マイグレーションの記録', () => {
  it('時刻（when）が、番号の順に必ず増えている', () => {
    const late = journal.entries.filter(
      (entry, i) => i > 0 && entry.when <= (journal.entries[i - 1]?.when ?? 0),
    );
    expect(late.map((entry) => entry.tag)).toEqual([]);
  });
});
