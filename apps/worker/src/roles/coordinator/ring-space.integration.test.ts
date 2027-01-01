import { rm, statfs, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { notifications, storages } from '@mirune/shared/db';
import { type World, startWorld } from '../../testing/world';
import { checkRingSpace, measureRingDisks } from './ring-space';

/*
 * 全録の録画先の空き容量の見張り：本物のPostgres・Redisと、一時ディレクトリに置いたスパースファイルのリング。
 */

let world: World;
let ringDir: string;

beforeAll(async () => {
  world = await startWorld();
  const [ring] = await world.db
    .select({ path: storages.path })
    .from(storages)
    .where(eq(storages.id, world.ringId));
  if (ring === undefined) throw new Error('全録の録画先がない');
  ringDir = ring.path;
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
});

afterEach(async () => {
  for (const name of ['1.ts', '2.ts', '1.json']) await rm(join(ringDir, name), { force: true });
});

/** 見かけの大きさだけを作る（mirakcのリングと同じスパースファイル） */
async function sparseRing(name: string, bytes: number): Promise<void> {
  await writeFile(join(ringDir, name), '');
  await truncate(join(ringDir, name), bytes);
}

const check = async () => {
  const summary = { ringSpaceShort: false };
  await checkRingSpace(world.deps(), summary);
  return summary;
};

describe('全録の録画先の空き容量', () => {
  it('リングがこれから使う分（見かけの大きさ − 使っている領域）を、ディスクごとに数える', async () => {
    await sparseRing('1.ts', 50_000_000);
    // 書き終わった分は、これから使う分に入らない。.ts でないファイルは数えない
    await writeFile(join(ringDir, '2.ts'), Buffer.alloc(1_000_000, 1));
    await writeFile(join(ringDir, '1.json'), Buffer.alloc(1_000_000, 1));
    const disks = await measureRingDisks(world.deps());
    expect(disks).toHaveLength(1);
    expect(disks[0]?.names).toEqual(['ring']);
    expect(disks[0]?.pendingBytes).toBeGreaterThan(49_000_000);
    expect(disks[0]?.pendingBytes).toBeLessThanOrEqual(50_000_000);
    const fs = await statfs(ringDir);
    // 同じディスクに別の試験が書くので、空きは測るたびに少し動く
    expect(Math.abs((disks[0]?.freeBytes ?? 0) - fs.bavail * fs.bsize)).toBeLessThan(256 * 2 ** 20);
  });

  it('空きが足りていれば知らせない', async () => {
    await sparseRing('1.ts', 50_000_000);
    expect((await check()).ringSpaceShort).toBe(false);
    expect(await world.db.select().from(notifications)).toEqual([]);
  });

  it('これから使う分が空きより多ければ、1回だけ知らせる（続く間は30分に1回）', async () => {
    const fs = await statfs(ringDir);
    await sparseRing('1.ts', fs.bavail * fs.bsize + 1_000_000_000);
    expect((await check()).ringSpaceShort).toBe(true);
    expect((await check()).ringSpaceShort).toBe(true);
    const rows = await world.db.select().from(notifications);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'low_space',
      severity: 'error',
      dedupeKey: 'low_space:ring',
    });
    const message = rows[0]?.message ?? '';
    expect(message).toContain('全録の録画先（ring）の空き容量は');
    expect(message.endsWith('。')).toBe(true);
    expect(message).not.toMatch(/mirakc|json|ts-file|data-file|recorder|スパース|リング/i);
  });
});
