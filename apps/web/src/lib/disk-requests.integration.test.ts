import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Database, createDb, runMigrations, seed, setupTasks } from '@mirune/shared/db';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';
import { POST as format } from '../app/api/settings/disks/format/route';
import { POST as list } from '../app/api/settings/disks/list/route';
import { POST as mount } from '../app/api/settings/disks/mount/route';
import { POST as register } from '../app/api/settings/disks/register/route';
import { isWslServer, loadActiveDiskTask } from './disk-requests';

/*
 * 画面からのディスクの追加のAPI（/api/settings/disks/*。docs/design/disk-wizard.md §3.1・§5）。routeの関数を本物のPostgresで呼ぶ。
 * 管理者のみに限ること（標準ユーザーは403）はproxy.tsが/api/settings/配下に対して行う（admin.integration.test.ts）。
 * 作業の実行はguard（deploy/install/guard-disk.test.ts）。ここでは行を作るまでと、登録の前の確認の依頼。
 */

const holder = vi.hoisted((): { db: Database | undefined; tasks: number[] } => ({
  db: undefined,
  tasks: [],
}));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./current-user', () => ({ getActorId: () => Promise.resolve(null) }));
vi.mock('./signals', () => ({
  signalSetupTask: (taskId: number) => {
    holder.tasks.push(taskId);
    return Promise.resolve();
  },
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  holder.db = db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await db.execute(sql`truncate table setup_tasks restart identity cascade`);
  holder.tasks = [];
});

const post = (body: unknown) =>
  new Request('http://192.0.2.10:8730/api/settings/disks/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const KEY = 'wwn:0x5000c500a1b2c3d4';
const UUID = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0';

async function rowOf(id: number) {
  const [row] = await db.select().from(setupTasks).where(eq(setupTasks.id, id));
  return row;
}

describe('ディスクの作業の依頼', () => {
  it('一覧は行を作るのみで、キューには積まない（guardが取得する）', async () => {
    const res = await list();
    expect(res.status).toBe(202);
    const { taskId } = (await res.json()) as { taskId: number };
    expect((await rowOf(taskId))?.kind).toBe('disk-list');
    expect((await rowOf(taskId))?.status).toBe('queued');
    expect(holder.tasks).toEqual([]);
  });

  it('フォーマットは入力の形を確かめ、ほかの作業が終わるまで409', async () => {
    for (const bad of [
      { diskKey: '/dev/sdb', purpose: 'archive', confirmModel: 'X' },
      { diskKey: KEY, purpose: 'other', confirmModel: 'X' },
      { diskKey: KEY, purpose: 'archive', confirmModel: '' },
      { diskKey: KEY, purpose: 'archive', confirmModel: 'a\nb' },
    ]) {
      expect((await format(post(bad))).status, JSON.stringify(bad)).toBe(400);
    }
    const ok = await format(post({ diskKey: KEY, purpose: 'archive', confirmModel: ' ST8000 ' }));
    expect(ok.status).toBe(202);
    const { taskId } = (await ok.json()) as { taskId: number };
    expect((await rowOf(taskId))?.params).toEqual({
      diskKey: KEY,
      purpose: 'archive',
      confirmModel: 'ST8000',
    });
    const busy = await mount(post({ diskKey: KEY, purpose: 'ring', fsUuid: UUID }));
    expect(busy.status).toBe(409);
    expect(await loadActiveDiskTask(db)).toEqual({ taskId, purpose: 'archive' });

    await db.update(setupTasks).set({ status: 'failed' }).where(eq(setupTasks.id, taskId));
    expect(await loadActiveDiskTask(db)).toBeNull();
    expect((await mount(post({ diskKey: KEY, purpose: 'ring', fsUuid: UUID }))).status).toBe(202);
  });

  it('登録は、終わった作業の結果のパスと用途で、マウントを前提にした確認を頼む', async () => {
    const res = await mount(post({ diskKey: KEY, purpose: 'ring', fsUuid: UUID }));
    const { taskId } = (await res.json()) as { taskId: number };
    // 終わっていなければ404
    expect((await register(post({ taskId }))).status).toBe(404);
    await db
      .update(setupTasks)
      .set({
        status: 'done',
        result: {
          kind: 'disk-mount',
          hostPath: '/srv/mirune/ring/disk3',
          containerPath: '/srv/mirune/ring/disk3',
          totalBytes: 8e12,
        },
      })
      .where(eq(setupTasks.id, taskId));
    const ok = await register(post({ taskId }));
    expect(ok.status).toBe(202);
    const body = (await ok.json()) as { taskId: number; kind: string; path: string };
    expect(body).toMatchObject({ kind: 'ring', path: '/srv/mirune/ring/disk3' });
    const probe = await rowOf(body.taskId);
    expect(probe?.kind).toBe('probe-storage');
    expect(probe?.params).toEqual({
      storageKind: 'ring',
      path: '/srv/mirune/ring/disk3',
      mountExpected: true,
    });
    expect(holder.tasks).toEqual([body.taskId]);
    // フォーマット・マウントでない作業は受け付けない
    expect((await register(post({ taskId: body.taskId }))).status).toBe(404);
    expect((await register(post({ taskId: 'x' }))).status).toBe(400);
  });
});

describe('WSL2の判定', () => {
  it('カーネルの版にmicrosoftを含めばWSL2', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirune-wsl-'));
    try {
      const file = join(dir, 'version');
      await writeFile(file, 'Linux version 6.6.36.6-microsoft-standard-WSL2 (gcc)\n');
      expect(await isWslServer(file)).toBe(true);
      await writeFile(file, 'Linux version 6.8.0-49-generic (buildd@lcy02)\n');
      expect(await isWslServer(file)).toBe(false);
      expect(await isWslServer(join(dir, 'none'))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
