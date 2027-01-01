import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type TestService, startTestPostgres, withRecording } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { insertKeep, removeKeepOwner } from './keep-copy';
import { runMigrations } from './migrate';
import { captures, keepOwners, keeps, programMedia } from './schema';
import { countViewerRecords, createViewer, deleteViewer, listViewers } from './viewers';

/*
 * 残すの持ち主（docs/design/users.md §6）と、人を消すときの2つの選択（§11）。
 *  - 残す＝持ち主の行を足す（keepsがなければ作る）。やめる＝自分の行を消し、持ち主がいなくなったらkeepsも消す
 *  - 人を消す：共通に移動する（持ち主とキャプチャをNULLに。すでに共通の行があれば重ねない）／一緒に消す（keepsは、持ち主が
 *    いなくなったものだけ消す。キャプチャの行を消し、ファイルの名前を返す）。最後の1人は消せない
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));
const NET = 32738;
const SVC = 1040;
const programIdOf = (eventId: number) => NET * 10 ** 10 + SVC * 10 ** 5 + eventId;

let pg: TestService;
let handle: DatabaseHandle;
let channelId = 0;
let haruka = 0;
let sora = 0;
let yu = 0;

const owners = async (eventId: number): Promise<(number | null)[]> =>
  (
    await handle.db
      .select()
      .from(keepOwners)
      .where(eq(keepOwners.programId, programIdOf(eventId)))
  )
    .map((row) => row.userId)
    .sort((a, b) => (a ?? 0) - (b ?? 0));
const hasKeep = async (eventId: number): Promise<boolean> =>
  (
    await handle.db
      .select()
      .from(keeps)
      .where(eq(keeps.programId, programIdOf(eventId)))
  ).length === 1;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  await runMigrations(handle.db, migrationsFolder);
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

beforeEach(async () => {
  const { db } = handle;
  await db.execute(
    sql`truncate table captures, keep_owners, keeps, program_media, recordings, programs, channels, users restart identity cascade`,
  );
  const ids: number[] = [];
  for (const name of ['はるか', 'そら', 'ゆう']) {
    const created = await createViewer(db, { name, color: 'blue', pinHash: null });
    if (!created.ok) throw new Error('準備に失敗した');
    ids.push(created.viewer.id);
  }
  [haruka = 0, sora = 0, yu = 0] = ids;
  const [channel] = await db.execute(
    sql`INSERT INTO channels (network_id, service_id, mirakc_service_id, name, transport_group, channel, type)
        VALUES (${NET}, ${SVC}, ${NET * 100000 + SVC}, 'テスト局', 'gr', '27', 'GR') RETURNING id`,
  );
  channelId = Number(channel?.id);
  for (const eventId of [1, 2, 3, 4]) {
    await db.execute(
      sql`INSERT INTO programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name)
          OVERRIDING SYSTEM VALUE VALUES (${programIdOf(eventId)}, ${programIdOf(eventId)}, ${channelId}, ${eventId},
            '2026-11-10T10:00:00Z'::timestamptz, '2026-11-10T11:00:00Z'::timestamptz, 3600000, ${`番組${eventId}`})`,
    );
  }
});

describe('残す・残すのをやめる', () => {
  it('残すと持ち主の行が付き、keepsは1行のまま。同じ持ち主の2回目は何もしない', async () => {
    const { db } = handle;
    const first = await insertKeep(db, { programId: programIdOf(1), userId: haruka });
    expect(first).toMatchObject({ created: true, ownerAdded: true });
    const again = await insertKeep(db, { programId: programIdOf(1), userId: haruka });
    expect(again).toMatchObject({ created: false, ownerAdded: false });
    const other = await insertKeep(db, { programId: programIdOf(1), userId: sora });
    expect(other).toMatchObject({ created: false, ownerAdded: true });
    // 共通（NULL）も1つだけ。NULLどうしを重ねない
    expect(await insertKeep(db, { programId: programIdOf(1), userId: null })).toMatchObject({
      ownerAdded: true,
    });
    expect(await insertKeep(db, { programId: programIdOf(1), userId: null })).toMatchObject({
      ownerAdded: false,
    });
    expect(await owners(1)).toEqual([null, haruka, sora]);
    expect(await hasKeep(1)).toBe(true);
  });

  it('やめるのは自分の行だけ。最後の持ち主が外れたら、同じ処理でkeepsも消える。共通の行は誰でも消せる', async () => {
    const { db } = handle;
    await insertKeep(db, { programId: programIdOf(1), userId: haruka });
    await insertKeep(db, { programId: programIdOf(1), userId: sora });
    await insertKeep(db, { programId: programIdOf(1), userId: null });

    expect(await removeKeepOwner(db, { programId: programIdOf(1), userId: haruka })).toEqual({
      owned: true,
      released: false,
    });
    // 持ち主の行がない人がやめても何も起きない
    expect(await removeKeepOwner(db, { programId: programIdOf(1), userId: yu })).toEqual({
      owned: false,
      released: false,
    });
    expect(await removeKeepOwner(db, { programId: programIdOf(1), userId: null })).toMatchObject({
      owned: true,
      released: false,
    });
    expect(await hasKeep(1)).toBe(true);
    expect(await removeKeepOwner(db, { programId: programIdOf(1), userId: sora })).toEqual({
      owned: true,
      released: true,
    });
    expect(await hasKeep(1)).toBe(false);
    expect(await owners(1)).toEqual([]);
    // 残していない番組
    expect(await removeKeepOwner(db, { programId: programIdOf(1), userId: sora })).toEqual({
      owned: false,
      released: false,
    });
  });

  it('同時に残す・やめるを重ねても、持ち主のいないkeepsも、keepsのない持ち主も残らない', async () => {
    const { db } = handle;
    await insertKeep(db, { programId: programIdOf(2), userId: haruka });
    for (let round = 0; round < 10; round += 1) {
      await Promise.all([
        removeKeepOwner(db, { programId: programIdOf(2), userId: haruka }),
        insertKeep(db, { programId: programIdOf(2), userId: sora }),
        insertKeep(db, { programId: programIdOf(2), userId: haruka }),
        removeKeepOwner(db, { programId: programIdOf(2), userId: sora }),
      ]);
      const left = await owners(2);
      expect(await hasKeep(2)).toBe(left.length > 0);
    }
  });
});

describe('人を消す', () => {
  async function setUp() {
    const { db } = handle;
    // 1：はるかだけ、2：はるかとそら、3：はるかと共通、4：そらだけ
    await insertKeep(db, { programId: programIdOf(1), userId: haruka });
    await insertKeep(db, { programId: programIdOf(2), userId: haruka });
    await insertKeep(db, { programId: programIdOf(2), userId: sora });
    await insertKeep(db, { programId: programIdOf(3), userId: haruka });
    await insertKeep(db, { programId: programIdOf(3), userId: null });
    await insertKeep(db, { programId: programIdOf(4), userId: sora });
    for (const [file, userId] of [
      ['a.jpg', haruka],
      ['b.jpg', haruka],
      ['c.jpg', sora],
    ] as const) {
      await db.insert(captures).values({
        userId,
        lineSec: 1,
        recordSec: 1,
        variant: 'converted',
        fileName: file,
        width: 1920,
        height: 1080,
        sizeBytes: 1000,
        title: 't',
        channelName: 'c',
        programStartAt: new Date(),
      });
    }
  }

  it('共通に移動する：持ち主とキャプチャがNULLになり、番組は守られたまま。すでに共通の行がある番組は重ならない', async () => {
    const { db } = handle;
    await setUp();
    expect(await deleteViewer(db, haruka, 'move')).toEqual({ ok: true, captureFiles: [] });
    expect(await owners(1)).toEqual([null]);
    expect(await owners(2)).toEqual([null, sora]);
    expect(await owners(3)).toEqual([null]);
    expect(await owners(4)).toEqual([sora]);
    expect(await db.select().from(keeps)).toHaveLength(4);
    const shots = await db.select().from(captures);
    expect(shots.map((s) => [s.fileName, s.userId]).sort()).toEqual([
      ['a.jpg', null],
      ['b.jpg', null],
      ['c.jpg', sora],
    ]);
    expect((await listViewers(db)).map((v) => v.id)).toEqual([sora, yu]);
  });

  it('一緒に消す：持ち主の行を消し、持ち主がいなくなったkeepsだけ消す。キャプチャの行を消し、ファイルの名前を返す', async () => {
    const { db } = handle;
    await setUp();
    const result = await deleteViewer(db, haruka, 'delete');
    expect(result.ok && result.captureFiles.sort()).toEqual(['a.jpg', 'b.jpg']);
    expect(await hasKeep(1)).toBe(false);
    // ほかの人（そら）や共通が残している番組は守られたまま
    expect(await owners(2)).toEqual([sora]);
    expect(await owners(3)).toEqual([null]);
    expect(await hasKeep(2)).toBe(true);
    expect(await hasKeep(3)).toBe(true);
    expect((await db.select().from(captures)).map((s) => s.fileName)).toEqual(['c.jpg']);
  });

  it('1人のときは消せない。いない人はnot_found', async () => {
    const { db } = handle;
    expect(await deleteViewer(db, 999_999, 'move')).toEqual({ ok: false, error: 'not_found' });
    await deleteViewer(db, haruka, 'move');
    await deleteViewer(db, sora, 'move');
    expect(await deleteViewer(db, yu, 'delete')).toEqual({ ok: false, error: 'last' });
    expect(await listViewers(db)).toHaveLength(1);
  });

  it('消す前の数：残した番組、そのうち保持期間を過ぎていてほかの持ち主がいない番組、キャプチャ', async () => {
    const { db } = handle;
    await setUp();
    const at = new Date('2026-11-20T00:00:00Z');
    const expire = async (eventId: number, expiresAt: Date) => {
      await db.insert(programMedia).values(
        await withRecording(db, {
          programId: programIdOf(eventId),
          kind: 'converted',
          status: 'ready',
          path: `/x/${eventId}.ts`,
          expiresAt,
        }),
      );
    };
    // 1（はるかだけ）と2（そらも残している）は期限を過ぎている。3は期限内
    await expire(1, new Date('2026-11-15T00:00:00Z'));
    await expire(2, new Date('2026-11-15T00:00:00Z'));
    await expire(3, new Date('2026-12-15T00:00:00Z'));
    expect(await countViewerRecords(db, haruka, at)).toEqual({
      kept: 3,
      keptExpired: 1,
      captures: 2,
    });
    expect(await countViewerRecords(db, sora, at)).toEqual({
      kept: 2,
      keptExpired: 0,
      captures: 1,
    });
    expect(await countViewerRecords(db, yu, at)).toEqual({ kept: 0, keptExpired: 0, captures: 0 });
  });
});
