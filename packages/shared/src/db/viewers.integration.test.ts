import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestService, ensureTestViewer, startTestPostgres } from '../testing';
import { type DatabaseHandle, createDb } from './client';
import { runMigrations } from './migrate';
import { clearViewerPin, createViewer, listViewers, updateViewer } from './viewers';
import { fileURLToPath } from 'node:url';

/*
 * ユーザーの行（docs/design/users.md §2）：人数は8人まで、名前は1〜12文字で重ならない（NFKC）、
 * PINを付けた・変えた・外したときはpin_changed_atが進む。
 */

const migrationsFolder = fileURLToPath(new URL('./migrations', import.meta.url));

let pg: TestService;
let handle: DatabaseHandle;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  await runMigrations(handle.db, migrationsFolder);
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

describe('ユーザー', () => {
  it('マイグレーションのあとは0人', async () => {
    expect(await listViewers(handle.db)).toHaveLength(0);
  });

  it('足すと並び順が続き、名前は前後の空白を取る。同じ名前（全角と半角、大文字と小文字）は断る', async () => {
    const { db } = handle;
    const first = await createViewer(db, { name: '  Haruka ', color: 'red', pinHash: null });
    expect(first).toMatchObject({ ok: true, viewer: { displayName: 'Haruka', sortOrder: 0 } });
    const second = await createViewer(db, { name: 'そら', color: 'purple', pinHash: 'h' });
    expect(second).toMatchObject({ ok: true, viewer: { sortOrder: 1 } });
    expect(second.ok && second.viewer.pinChangedAt).toBeInstanceOf(Date);
    expect(await createViewer(db, { name: 'ＨＡＲＵＫＡ', color: 'blue', pinHash: null })).toEqual({
      ok: false,
      error: 'duplicate',
    });
    expect(await createViewer(db, { name: '   ', color: 'blue', pinHash: null })).toEqual({
      ok: false,
      error: 'empty',
    });
    expect(await createViewer(db, { name: 'あ'.repeat(13), color: 'blue', pinHash: null })).toEqual(
      {
        ok: false,
        error: 'too_long',
      },
    );
    expect(
      await createViewer(db, { name: 'あ'.repeat(12), color: 'blue', pinHash: null }),
    ).toMatchObject({ ok: true });
  });

  it('8人までで、9人目は断る', async () => {
    const { db } = handle;
    const have = (await listViewers(db)).length;
    for (let i = have; i < 8; i += 1) {
      expect(
        await createViewer(db, { name: `人${i}`, color: 'gray', pinHash: null }),
      ).toMatchObject({
        ok: true,
      });
    }
    expect(await createViewer(db, { name: '9人目', color: 'gray', pinHash: null })).toEqual({
      ok: false,
      error: 'limit',
    });
  });

  it('名前と色を変えてもPINの世代は進まない。PINを付ける・外すと進む。自分の名前には変えられる', async () => {
    const { db } = handle;
    const viewer = await ensureTestViewer(db);
    const same = await updateViewer(db, viewer.id, { name: viewer.displayName, color: 'green' });
    expect(same).toMatchObject({ ok: true, viewer: { color: 'green', pinChangedAt: null } });
    const at = new Date('2026-11-20T00:00:00.000Z');
    const withPin = await updateViewer(db, viewer.id, { pinHash: 'hash' }, at);
    expect(withPin).toMatchObject({ ok: true, viewer: { pinHash: 'hash', pinChangedAt: at } });
    const later = new Date('2026-11-21T00:00:00.000Z');
    expect(await clearViewerPin(db, viewer.id, later)).toBe(true);
    const [after] = await listViewers(db);
    expect(after).toMatchObject({ pinHash: null, pinChangedAt: later });
    expect(await updateViewer(db, 999_999, { name: 'だれか' })).toEqual({
      ok: false,
      error: 'not_found',
    });
    const [other] = (await listViewers(db)).slice(1);
    expect(await updateViewer(db, viewer.id, { name: other?.displayName ?? '' })).toEqual({
      ok: false,
      error: 'duplicate',
    });
  });
});
