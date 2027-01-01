import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrationsThrough } from './migration-test-helpers';

/*
 * マイグレーション0051：残すの持ち主・予約の作った人・キャプチャの人（docs/design/users.md §6、§8、§9）。
 * 0050まで当てた形のDBに、ユーザーと残した番組（残した人あり・共通）を入れてから0051を当てる。確かめること：
 * 今ある残した番組の持ち主が`keep_owners`に写る（NULLはNULLのまま共通）、`keeps.user_id`は残る、
 * 新しい列（予約・毎回予約の作った人、キャプチャの人）が入る、持ち主の一意（NULLどうしも重ねない）、
 * 持ち主を消すと行が消え（人を消す）、`keeps`の行を消すと持ち主も消える、作った人を消すとNULLになる。
 */

const LAST = '0051_viewers_owners';
const PREVIOUS = '0050_viewers';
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

describe('マイグレーション0051', () => {
  it('今ある残した番組の持ち主を写し、新しい列と一意の決まりが付く', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);

    // 0050のあとは利用者が0人。ユーザーを2人入れる
    const [haruka] = await exec(
      sql`INSERT INTO users (login, display_name) VALUES ('viewer:a', 'はるか') RETURNING id`,
    );
    const [sora] = await exec(
      sql`INSERT INTO users (login, display_name, sort_order) VALUES ('viewer:b', 'そら', 1) RETURNING id`,
    );
    const [channel] = await exec(
      sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
          VALUES (${NET}, ${SVC}, ${NET * 100000 + SVC}, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
    );
    for (const eventId of [1, 2, 3]) {
      await exec(
        sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
            OVERRIDING SYSTEM VALUE VALUES (${programIdOf(eventId)}, ${programIdOf(eventId)}, ${channel?.id}, ${eventId},
              '2026-11-10T10:00:00Z'::timestamptz, '2026-11-10T11:00:00Z'::timestamptz, 3600000, ${`番組${eventId}`})`,
      );
    }
    await exec(
      sql`INSERT INTO keeps (program_id, user_id) VALUES (${programIdOf(1)}, ${haruka?.id})`,
    );
    await exec(
      sql`INSERT INTO keeps (program_id, user_id) VALUES (${programIdOf(2)}, ${sora?.id})`,
    );
    await exec(sql`INSERT INTO keeps (program_id, user_id) VALUES (${programIdOf(3)}, NULL)`);
    await exec(sql`INSERT INTO reservation_rules (kind, keyword) VALUES ('keyword', 'ラーメン')`);
    await exec(
      sql`INSERT INTO captures (program_id, line_sec, record_sec, variant, file_name, width, height, size_bytes, title, channel_name, program_start_at)
          VALUES (${programIdOf(1)}, 10, 10, 'converted', 'a.jpg', 1920, 1080, 1000, '番組1', 'テスト局', now())`,
    );

    await runMigrationsThrough(db, LAST);

    // 持ち主が写る（NULLは共通のまま）。keeps.user_idは消さない
    const owners = await exec(
      sql`SELECT program_id::bigint AS program_id, user_id FROM keep_owners ORDER BY program_id`,
    );
    expect(
      owners.map((row) => [
        Number(row.program_id),
        row.user_id === null ? null : Number(row.user_id),
      ]),
    ).toEqual([
      [programIdOf(1), Number(haruka?.id)],
      [programIdOf(2), Number(sora?.id)],
      [programIdOf(3), null],
    ]);
    expect(await exec(sql`SELECT 1 FROM keeps WHERE user_id IS NOT NULL`)).toHaveLength(2);

    // 新しい列は既存の行ではNULL（共通）
    expect(await exec(sql`SELECT 1 FROM captures WHERE user_id IS NULL`)).toHaveLength(1);
    expect(await exec(sql`SELECT 1 FROM reservation_rules WHERE created_by IS NULL`)).toHaveLength(
      1,
    );

    // 同じ持ち主の行は重ねられない。共通（NULL）どうしも重ねられない
    await expect(
      exec(
        sql`INSERT INTO keep_owners (program_id, user_id) VALUES (${programIdOf(1)}, ${haruka?.id})`,
      ),
    ).rejects.toThrow();
    await expect(
      exec(sql`INSERT INTO keep_owners (program_id, user_id) VALUES (${programIdOf(3)}, NULL)`),
    ).rejects.toThrow();
    // 同じ番組に、別の人と共通は重ねられる
    await exec(
      sql`INSERT INTO keep_owners (program_id, user_id) VALUES (${programIdOf(1)}, ${sora?.id})`,
    );
    await exec(sql`INSERT INTO keep_owners (program_id, user_id) VALUES (${programIdOf(1)}, NULL)`);
  });

  it('人を消すと持ち主の行が消え、作った人とキャプチャの人はNULLになる。keepsを消すと持ち主も消える', async () => {
    const { db } = handle;
    const exec = (query: ReturnType<typeof sql>) => db.execute(query);
    const [user] = await exec(
      sql`INSERT INTO users (login, display_name, sort_order) VALUES ('viewer:c', 'ゆう', 2) RETURNING id`,
    );
    await exec(
      sql`INSERT INTO reservation_rules (kind, keyword, created_by) VALUES ('keyword', 'カレー', ${user?.id})`,
    );
    await exec(sql`UPDATE captures SET user_id = ${user?.id}`);
    await exec(
      sql`INSERT INTO keep_owners (program_id, user_id) VALUES (${programIdOf(2)}, ${user?.id})`,
    );
    await exec(sql`DELETE FROM users WHERE id = ${user?.id}`);
    expect(
      await exec(sql`SELECT 1 FROM keep_owners WHERE program_id = ${programIdOf(2)}`),
    ).toHaveLength(1);
    expect(
      await exec(sql`SELECT 1 FROM reservation_rules WHERE created_by IS NOT NULL`),
    ).toHaveLength(0);
    expect(await exec(sql`SELECT 1 FROM captures WHERE user_id IS NOT NULL`)).toHaveLength(0);

    await exec(sql`DELETE FROM keeps WHERE program_id = ${programIdOf(1)}`);
    expect(
      await exec(sql`SELECT 1 FROM keep_owners WHERE program_id = ${programIdOf(1)}`),
    ).toHaveLength(0);
  });
});
