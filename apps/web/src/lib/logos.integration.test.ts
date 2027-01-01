import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database, channels, createDb, runMigrations, stationLogos } from '@mirune/shared/db';
import { readPngSize } from '@mirune/shared/domain';
import { listGuideChannels } from './guide';
import { getChannelLogo } from './logos';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';

/* 本物のPostgres（testcontainers）で、局ロゴの引き当てと、番組表の局の一覧に付く版を確かめる */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;

/** IHDRだけを持つ最小のPNG（幅と高さを読めればよい）。実物のPNGはリポジトリに入れない */
const png = (width: number, height: number, tag: number): Buffer => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
    Buffer.from('IHDR', 'latin1'),
    ihdr,
    Buffer.from([tag]),
  ]);
};

const id: Record<string, number> = {};

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);

  const add = async (
    key: string,
    networkId: number,
    serviceId: number,
    logoId: number | null,
    sortOrder: number,
  ) => {
    const [row] = await db
      .insert(channels)
      .values({
        networkId,
        serviceId,
        mirakcServiceId: networkId * 100000 + serviceId,
        name: key,
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
        logoId,
        sortOrder,
      })
      .returning({ id: channels.id });
    if (row === undefined) throw new Error('局を作れなかった');
    id[key] = row.id;
  };
  await add('日テレ', 32738, 1040, 17, 1);
  await add('NHK', 32736, 1024, 0, 2);
  await add('テレ朝１', 32741, 1064, 1, 3);
  await add('テレ朝２', 32741, 1065, 2, 4);
  await add('ロゴのIDなし', 32739, 1048, null, 5);
  await add('まだ集まっていない', 32740, 1056, 8, 6);
  await db.insert(stationLogos).values([
    // 日テレ：0（表示向けでない）、3（72×36）、5（64×36）。5を使う
    { networkId: 32738, logoId: 17, logoType: 0, logoVersion: 9, png: png(48, 24, 1) },
    { networkId: 32738, logoId: 17, logoType: 3, logoVersion: 9, png: png(72, 36, 2) },
    { networkId: 32738, logoId: 17, logoType: 5, logoVersion: 9, png: png(64, 36, 3) },
    // NHK：logo_id 0は「なし」ではない。3だけ
    { networkId: 32736, logoId: 0, logoType: 3, logoVersion: 2, png: png(72, 36, 4) },
    // テレ朝は、サブチャンネルごとに別のロゴ（網は同じ）
    { networkId: 32741, logoId: 1, logoType: 5, logoVersion: 3, png: png(64, 36, 5) },
    { networkId: 32741, logoId: 2, logoType: 5, logoVersion: 3, png: png(64, 36, 6) },
    // 表示向けでない種類しかない局（「まだ集まっていない」のID 8）
    { networkId: 32740, logoId: 8, logoType: 1, logoVersion: 1, png: png(36, 24, 7) },
    // 網が違えば、同じlogo_idでも別のロゴ（日テレの17とは別物）
    { networkId: 32999, logoId: 17, logoType: 5, logoVersion: 1, png: png(64, 36, 8) },
  ]);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('getChannelLogo', () => {
  it('番組表向けの種類のうち、先のもの（5、なければ3）を返す', async () => {
    const ntv = await getChannelLogo(db, id['日テレ'] ?? 0);
    expect(ntv).toMatchObject({ type: 5, version: 9 });
    expect(readPngSize(ntv?.png ?? Buffer.alloc(0))).toEqual({ width: 64, height: 36 });
    const nhk = await getChannelLogo(db, id.NHK ?? 0);
    expect(nhk).toMatchObject({ type: 3, version: 2 });
  });

  it('ロゴのIDが0（NHK）の局にもロゴが付く。IDが分からない局、まだ集まっていない局、局がないときはnull', async () => {
    expect(await getChannelLogo(db, id.NHK ?? 0)).not.toBeNull();
    expect(await getChannelLogo(db, id['ロゴのIDなし'] ?? 0)).toBeNull();
    expect(await getChannelLogo(db, id['まだ集まっていない'] ?? 0)).toBeNull();
    expect(await getChannelLogo(db, 999_999)).toBeNull();
  });

  it('サブチャンネルごとに別のロゴを返す。網が違う同じlogo_idのロゴは混ざらない', async () => {
    const a = await getChannelLogo(db, id['テレ朝１'] ?? 0);
    const b = await getChannelLogo(db, id['テレ朝２'] ?? 0);
    expect(a?.png.equals(b?.png ?? Buffer.alloc(0))).toBe(false);
    expect(a?.etag).not.toBe(b?.etag);
    const ntv = await getChannelLogo(db, id['日テレ'] ?? 0);
    expect(ntv?.png.at(-1)).toBe(3);
  });

  it('ETagは版と種類と中身から決まる（引用符つき）', async () => {
    const ntv = await getChannelLogo(db, id['日テレ'] ?? 0);
    expect(ntv?.etag).toMatch(/^"9-5-[0-9a-f]{16}"$/);
    expect((await getChannelLogo(db, id['日テレ'] ?? 0))?.etag).toBe(ntv?.etag);
  });
});

describe('番組表の局の一覧の局ロゴの版', () => {
  it('ロゴのある局だけ版を持つ。NHKの0は版あり、表示向けがない局とロゴのIDなしはnull', async () => {
    const list = await listGuideChannels(db, 'all');
    expect(list.map((c) => [c.name, c.logoVersion])).toEqual([
      ['日テレ', 9],
      ['NHK', 2],
      ['テレ朝１', 3],
      ['テレ朝２', 3],
      ['ロゴのIDなし', null],
      ['まだ集まっていない', null],
    ]);
  });
});
