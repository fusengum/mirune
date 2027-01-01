import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0050：ユーザーを分ける（docs/design/users.md §12）。0049まで当てた「このMiruneでひとつの行」の形のDBに、
 * 人ごとの記録・残した番組・キャプチャを入れてから0050を当てて確かめる。確かめること：
 * 新しい列（色・PIN・並び順）が入り既定が付く、人ごとの記録・残した番組・キャプチャ・利用者の行が消える、
 * 番組・シリーズ・設定・録画などの共通のデータは消えない、操作した人の列はNULLになり行は残る、
 * 外部キーが付け替わる（keepsはset null、user_keywordsはcascade）、残した人がNULLの行を入れられる。
 *
 * 0050のデータの手順（生成し直しても、これを戻す）：構造のSQL（drizzle-kit generateが出す）のあとに、次を足す。
 *   DELETE FROM watch_events, watch_states, recommendation_logs, recommendation_snapshots, recommendation_hidden, series_rules, user_keywords,
 *   keeps, captures の全行 → config_revisions・setup_tasks・cm_logosのcreated_byをNULL → DELETE FROM users
 * 制約は先に付け替えてあるので、利用者の行を消してもほかの表は止まらない。
 */

const LAST = '0050_viewers';
const PREVIOUS = '0049_recommendation_hidden';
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

describe('マイグレーション0050', () => {
  it('人ごとの記録・残した番組・キャプチャ・利用者の行を消し、共通のデータと操作した人の行は残す', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);
    const count = async (table: string): Promise<number> =>
      Number((await exec(sql`SELECT count(*) AS n FROM ${sql.identifier(table)}`))[0]?.n);

    // 0022が作ったこのMiruneでひとつの行がいる
    expect(await count('users')).toBe(1);
    const userId = Number((await exec(sql`SELECT id FROM users`))[0]?.id);

    const [channel] = await exec(
      sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
          VALUES (${NET}, ${SVC}, ${NET * 100000 + SVC}, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
    );
    const channelId = Number(channel?.id);
    for (const eventId of [1, 2]) {
      await exec(
        sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
            OVERRIDING SYSTEM VALUE VALUES (${programIdOf(eventId)}, ${programIdOf(eventId)}, ${channelId}, ${eventId},
              '2026-11-10T10:00:00Z'::timestamptz, '2026-11-10T11:00:00Z'::timestamptz, 3600000, ${`番組${eventId}`})`,
      );
    }
    const [series] = await exec(
      sql`INSERT INTO series (key, name, channel_id, basis) VALUES ('eit:1', 'シリーズ', ${channelId}, 'eit_series') RETURNING id`,
    );
    await exec(
      sql`INSERT INTO series_rules (series_id, user_id) VALUES (${series?.id}, ${userId})`,
    );
    await exec(sql`INSERT INTO user_keywords (user_id, keyword) VALUES (${userId}, 'ラーメン')`);
    await exec(
      sql`INSERT INTO watch_states (user_id, program_id, position_ms) VALUES (${userId}, ${programIdOf(1)}, 1000)`,
    );
    await exec(
      sql`INSERT INTO watch_events (user_id, program_id, entry, ending) VALUES (${userId}, ${programIdOf(1)}, 'home', 'partial')`,
    );
    await exec(
      sql`INSERT INTO recommendation_logs (user_id, program_id, day, rank, score, reason_kind)
          VALUES (${userId}, ${programIdOf(1)}, '2026-11-10', 1, 0.5, 'genre')`,
    );
    await exec(
      sql`INSERT INTO recommendation_snapshots (user_id, computed_at, personal, items, frequent)
          VALUES (${userId}, now(), true, '[]'::jsonb, '[]'::jsonb)`,
    );
    await exec(
      sql`INSERT INTO recommendation_hidden (user_id, unit_key, name, channel_name)
          VALUES (${userId}, 'series:1', '番組1', 'テスト局')`,
    );
    await exec(sql`INSERT INTO keeps (program_id, user_id) VALUES (${programIdOf(1)}, ${userId})`);
    await exec(
      sql`INSERT INTO captures (program_id, line_sec, record_sec, variant, file_name, width, height, size_bytes, title, channel_name, program_start_at)
          VALUES (${programIdOf(1)}, 10, 10, 'converted', 'a.jpg', 1920, 1080, 1000, '番組1', 'テスト局', now())`,
    );
    await exec(
      sql`INSERT INTO config_revisions (target, yaml, hash, apply_mode, created_by)
          VALUES ('mirakc_a', 'x', 'h', 'now', ${userId})`,
    );
    await exec(sql`INSERT INTO setup_tasks (kind, created_by) VALUES ('detect-tuners', ${userId})`);
    await exec(
      sql`INSERT INTO cm_logos (channel_id, version, status, created_by) VALUES (${channelId}, 1, 'draft', ${userId})`,
    );

    await runMigrationsThrough(db, LAST);

    // 人ごとの記録・残した番組・キャプチャ・利用者の行は消える
    for (const table of [
      'users',
      'series_rules',
      'user_keywords',
      'watch_states',
      'watch_events',
      'recommendation_logs',
      'recommendation_snapshots',
      'recommendation_hidden',
      'keeps',
      'captures',
    ]) {
      expect(await count(table), table).toBe(0);
    }
    // 共通のデータは消えない。操作した人の列はNULLになり、行は残る
    expect(await count('programs')).toBe(2);
    expect(await count('series')).toBe(1);
    expect(await count('channels')).toBe(1);
    expect(await count('config_revisions')).toBe(1);
    expect(await count('setup_tasks')).toBe(1);
    expect(await count('cm_logos')).toBe(1);
    expect(await exec(sql`SELECT 1 FROM config_revisions WHERE created_by IS NULL`)).toHaveLength(
      1,
    );
    expect(await exec(sql`SELECT 1 FROM setup_tasks WHERE created_by IS NULL`)).toHaveLength(1);
    expect(await exec(sql`SELECT 1 FROM cm_logos WHERE created_by IS NULL`)).toHaveLength(1);
  });

  it('新しい列に既定が付き、外部キーの動きが替わる（keepsはset null、user_keywordsはcascade）', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);
    const [user] = await exec(
      sql`INSERT INTO users (login, display_name) VALUES ('viewer:test', 'はるか') RETURNING id, color, pin_hash, pin_changed_at, sort_order`,
    );
    expect(user).toMatchObject({
      color: 'blue',
      pin_hash: null,
      pin_changed_at: null,
      sort_order: 0,
    });
    // 色は決まった6色のみ
    await expect(
      exec(sql`UPDATE users SET color = 'pink' WHERE id = ${user?.id}`),
    ).rejects.toThrow();

    // 残した人がNULL（共通）の行を入れられ、残した人を消すとNULLになる（番組の守りは残る）
    await exec(
      sql`INSERT INTO keeps (program_id, user_id) VALUES (${programIdOf(1)}, ${user?.id})`,
    );
    await exec(sql`INSERT INTO keeps (program_id, user_id) VALUES (${programIdOf(2)}, NULL)`);
    await exec(sql`INSERT INTO user_keywords (user_id, keyword) VALUES (${user?.id}, 'ラーメン')`);
    await exec(sql`DELETE FROM users WHERE id = ${user?.id}`);
    expect(await exec(sql`SELECT 1 FROM keeps WHERE user_id IS NULL`)).toHaveLength(2);
    expect(await exec(sql`SELECT 1 FROM user_keywords`)).toHaveLength(0);
  });
});
