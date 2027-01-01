import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CM_GENRE_CHOICES } from '../domain/cm-genres';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrations } from './migrate';
import {
  readSetting,
  readSettings,
  readTelopSettings,
  readTranscriptSettings,
  writeSetting,
} from './settings';

/* 文字起こしの設定の読み方（docs/design/transcript-search.md §7.5）：行がなければ既定、形が違えばその設定のみ既定 */

let pg: TestService;
let handle: DatabaseHandle;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 2 });
  await runMigrations(handle.db, fileURLToPath(new URL('./migrations', import.meta.url)));
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('readTranscriptSettings', () => {
  it('行がなければ、オンで、すべてのジャンル', async () => {
    await handle.db.execute(sql`delete from settings where key like 'transcripts.%'`);
    expect(await readTranscriptSettings(handle.db)).toEqual({
      enabled: true,
      genres: [...CM_GENRE_CHOICES],
    });
  });

  it('書いた値を読む。ジャンルは整えて返す', async () => {
    await writeSetting(handle.db, 'transcripts.enabled', false);
    await writeSetting(handle.db, 'transcripts.genres', [15, 3]);
    expect(await readTranscriptSettings(handle.db)).toEqual({ enabled: false, genres: [3, 15] });
  });

  it('値の形が違う設定は、その設定のみ既定に戻す', async () => {
    await handle.db.execute(
      sql`insert into settings (key, value) values ('transcripts.enabled', '"yes"'::jsonb)
          on conflict (key) do update set value = excluded.value`,
    );
    expect(await readTranscriptSettings(handle.db)).toEqual({ enabled: true, genres: [3, 15] });
  });
});

describe('readTelopSettings', () => {
  it('行がなければ、オンで、情報・バラエティ・ドキュメンタリー', async () => {
    await handle.db.execute(sql`delete from settings where key like 'telops.%'`);
    expect(await readTelopSettings(handle.db)).toEqual({ enabled: true, genres: [2, 5, 8] });
  });

  it('書いた値を読む。形が違う設定は、その設定のみ既定に戻す', async () => {
    await writeSetting(handle.db, 'telops.enabled', false);
    await writeSetting(handle.db, 'telops.genres', [8, 0]);
    expect(await readTelopSettings(handle.db)).toEqual({ enabled: false, genres: [0, 8] });
    await handle.db.execute(
      sql`insert into settings (key, value) values ('telops.genres', '"x"'::jsonb)
          on conflict (key) do update set value = excluded.value`,
    );
    expect(await readTelopSettings(handle.db)).toEqual({ enabled: false, genres: [2, 5, 8] });
  });
});

describe('readSettings', () => {
  it('まとめて読む：並びは鍵のまま、行がなければ既定、1件ずつ読むのと同じ値', async () => {
    await handle.db.execute(
      sql`delete from settings where key in ('maintenance.time', 'backup.keep_daily', 'retention.enabled')`,
    );
    await writeSetting(handle.db, 'backup.keep_daily', 14);
    const keys = ['retention.enabled', 'backup.keep_daily', 'maintenance.time'] as const;
    const values = await readSettings(handle.db, keys);
    expect(values).toEqual([true, 14, '04:00']);
    expect(values).toEqual(await Promise.all(keys.map((key) => readSetting(handle.db, key))));
  });

  it('値の形が違えば、1件ずつ読むときと同じく投げる', async () => {
    await handle.db.execute(
      sql`insert into settings (key, value) values ('maintenance.time', '"25:00"'::jsonb)
          on conflict (key) do update set value = excluded.value`,
    );
    await expect(
      readSettings(handle.db, ['retention.enabled', 'maintenance.time']),
    ).rejects.toThrow();
    await handle.db.execute(sql`delete from settings where key = 'maintenance.time'`);
  });
});
