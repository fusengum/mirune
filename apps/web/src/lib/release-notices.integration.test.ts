import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  createDb,
  runMigrations,
  seed,
  setupTasks,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';
import { dismissStatusAlerts, loadHomeStatus, loadViewerStatus, sharedHomeStatus } from './home';
import { loadReleaseStatus } from './release-status';

// APP_VERSIONは読み込みのときに決まるので、読み込みの前に入れる
vi.hoisted(() => {
  process.env.MIRUNE_VERSION = '0.11.0';
});

/*
 * 新しいバージョンの知らせ（docs/design/release-update.md §5.4）：管理者のみ、異常とは別、「確認しました」で消え、
 * さらに新しいバージョンでは再び出る。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let adminId: number;
let memberId: number;

const latest = (version: string) => ({
  checkedAt: '2026-12-31T00:00:00.000Z',
  ok: true,
  error: null,
  version,
  tag: `v${version}`,
});

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url);
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  const rows = await db
    .insert(users)
    .values([
      { login: 'viewer:admin', displayName: 'あ', role: 'admin', sortOrder: 1 },
      { login: 'viewer:member', displayName: 'い', role: 'standard', sortOrder: 2 },
    ])
    .returning({ id: users.id });
  adminId = rows[0]!.id;
  memberId = rows[1]!.id;
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  sharedHomeStatus.clear(db);
  await db.delete(setupTasks);
  await db.update(users).set({ dismissedStatusAlerts: [] });
  await writeSetting(db, 'release.source', { provider: 'github', id: 'x' });
  await writeSetting(db, 'release.latest', latest('9999.0.0'));
});

describe('新しいバージョンの判定', () => {
  it('取得元があり、使用しているものより新しいときのみ', async () => {
    expect((await loadReleaseStatus(db)).newVersion?.version).toBe('9999.0.0');
    expect((await loadReleaseStatus(db, '9999.0.0')).newVersion).toBeNull();
    expect((await loadReleaseStatus(db, 'dev')).newVersion).toBeNull();
    await writeSetting(db, 'release.source', null);
    expect((await loadReleaseStatus(db)).newVersion).toBeNull();
  });
});

describe('知らせ', () => {
  it('異常とは別に出し、色には影響しない', async () => {
    const status = await loadHomeStatus(db);
    expect(status.notices).toEqual([
      {
        key: 'release:9999.0.0',
        tone: 'info',
        text: '新しいバージョン（v9999.0.0）があります。',
        href: '/settings/update',
        linkLabel: '詳細を確認',
      },
    ]);
    expect(status.alerts).toEqual([]);
    expect(status.tone).toBe('ok');
  });

  it('管理者にのみ出す', async () => {
    expect((await loadViewerStatus(db, adminId)).notices).toHaveLength(1);
    expect((await loadViewerStatus(db, memberId)).notices).toEqual([]);
    expect((await loadViewerStatus(db, null)).notices).toEqual([]);
  });

  it('確認した鍵は出さず、さらに新しいバージョンでは出す', async () => {
    await db
      .update(users)
      .set({ dismissedStatusAlerts: ['release:9999.0.0'] })
      .where(eq(users.id, adminId));
    expect((await loadViewerStatus(db, adminId)).notices).toEqual([]);
    await writeSetting(db, 'release.latest', latest('9999.0.1'));
    expect((await loadViewerStatus(db, adminId)).notices).toHaveLength(1);
  });

  it('「確認しました」で、知らせの鍵を記録する', async () => {
    await dismissStatusAlerts(db, adminId, ['release:9999.0.0']);
    expect((await loadViewerStatus(db, adminId)).notices).toEqual([]);
  });

  it('作り物の鍵は記録しない', async () => {
    await dismissStatusAlerts(db, adminId, ['release:0.0.1']);
    const [row] = await db.select().from(users).where(eq(users.id, adminId));
    expect(row?.dismissedStatusAlerts).toEqual([]);
  });
});

describe('更新中の知らせ', () => {
  const task = async (
    kind: 'update-plan' | 'update-apply' | 'update-rollback',
    status: 'queued' | 'running' | 'done' | 'failed',
  ) => {
    await db.delete(setupTasks);
    await db.insert(setupTasks).values({ kind, status, params: {} });
  };

  it('実行か復元が待ちか実行中の間は、すべてのユーザーに出す', async () => {
    for (const kind of ['update-apply', 'update-rollback'] as const) {
      for (const status of ['queued', 'running'] as const) {
        await task(kind, status);
        for (const id of [adminId, memberId, null]) {
          const viewed = await loadViewerStatus(db, id);
          expect(viewed.updating).toBe(true);
          expect(viewed.alerts).toEqual([]);
          expect(viewed.tone).toBe('ok');
        }
      }
    }
  });

  it('終わったあとと、見込みの作成中は出さない', async () => {
    expect((await loadHomeStatus(db)).updating).toBe(false);
    for (const status of ['done', 'failed'] as const) {
      await task('update-apply', status);
      expect((await loadHomeStatus(db)).updating).toBe(false);
    }
    await task('update-plan', 'running');
    expect((await loadHomeStatus(db)).updating).toBe(false);
  });
});
