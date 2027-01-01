import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Database, createDb, runMigrations } from '@mirune/shared/db';
import { type TestService, ensureTestViewer, startTestPostgres } from '@mirune/shared/testing';
import {
  captionFontData,
  captionFontVersion,
  getCaptionFontSettings,
  getPlayerCaptionFont,
  installCaptionFonts,
  listInstalledCaptionFonts,
  removeCaptionFont,
  setCaptionFontChoice,
} from './caption-fonts';

/*
 * 字幕の字体の保存と、人ごとの選択を、本物のPostgresで確かめる（docs/design/playback.md §11.7）。
 * 字体は試験の中で小さなsfntを組み立てる（本物の字体はリポジトリに入れない）
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

/** head表とname表だけの、単体のsfnt */
function smallFont(family: string): Uint8Array {
  const text = new Uint8Array(family.length * 2);
  for (let i = 0; i < family.length; i += 1) text[i * 2 + 1] = family.charCodeAt(i);
  const name = new Uint8Array(18 + text.length);
  const nv = new DataView(name.buffer);
  nv.setUint16(2, 1);
  nv.setUint16(4, 18);
  nv.setUint16(6, 3);
  nv.setUint16(8, 1);
  nv.setUint16(10, 0x409);
  nv.setUint16(12, 1);
  nv.setUint16(14, text.length);
  name.set(text, 18);
  const nameAt = 12 + 2 * 16 + 56;
  const out = new Uint8Array(nameAt + ((name.length + 3) & ~3));
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x00010000);
  v.setUint16(4, 2);
  const tables: [string, number, Uint8Array][] = [
    ['head', 12 + 2 * 16, new Uint8Array(54)],
    ['name', nameAt, name],
  ];
  tables.forEach(([tag, at, data], i) => {
    for (let c = 0; c < 4; c += 1) out[12 + i * 16 + c] = tag.charCodeAt(c);
    v.setUint32(12 + i * 16 + 8, at);
    v.setUint32(12 + i * 16 + 12, data.length);
    out.set(data, at);
  });
  return out;
}

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let userId: number;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  userId = (await ensureTestViewer(db)).id;
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('字幕の字体', () => {
  it('入れていなければ、既定は同梱の字体（プレーヤーはnull）', async () => {
    expect(await listInstalledCaptionFonts(db)).toEqual([]);
    expect(await getPlayerCaptionFont(db, userId)).toBeNull();
    expect((await getCaptionFontSettings(db, userId)).selected).toBe('bundled');
  });

  it('字体を入れると、丸ゴシックが既定になり、選び直せて、取り除くと同梱に戻る', async () => {
    const result = await installCaptionFonts(db, [
      smallFont('Windows TV MaruGothic'),
      smallFont('Windows TV Gothic'),
    ]);
    expect(result).toEqual({ ok: true, installed: ['maru', 'gothic'] });
    expect((await captionFontData(db, 'maru'))?.length).toBeGreaterThan(0);
    expect(await captionFontVersion(db, 'futo')).toBeNull();
    expect((await getPlayerCaptionFont(db, userId))?.kind).toBe('maru');

    await setCaptionFontChoice(db, userId, 'gothic');
    expect((await getPlayerCaptionFont(db, userId))?.kind).toBe('gothic');

    await removeCaptionFont(db, 'gothic');
    expect(await getPlayerCaptionFont(db, userId)).toBeNull();
    // 同じ字体を入れ直すと、読み直しの印が変わる
    const before = await captionFontVersion(db, 'maru');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await installCaptionFonts(db, [smallFont('Windows TV MaruGothic')]);
    expect(await captionFontVersion(db, 'maru')).not.toBe(before);
  });

  it('3つのどれでもないファイルは入れない', async () => {
    expect(await installCaptionFonts(db, [smallFont('Windows TV PGothic')])).toEqual({
      ok: false,
      error: 'no_match',
    });
  });
});
