import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  exportFiles,
  exportTargets,
  programMedia,
  programs,
  runMigrations,
  seed,
  setupTasks,
} from '@mirune/shared/db';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import { POST as estimate } from '../app/api/settings/export/estimate/route';
import { POST as scan } from '../app/api/settings/export/scan/route';
import { DELETE, PATCH } from '../app/api/settings/export/targets/[id]/route';
import { POST as retry } from '../app/api/settings/export/targets/[id]/retry/route';
import { GET, POST } from '../app/api/settings/export/targets/route';

/*
 * 設定の「録画のバックアップ」のAPI（/api/settings/export/*）。routeの関数を本物のPostgresで呼ぶ。
 * 管理者のみに限ること（標準ユーザーは403）はproxy.tsが/api/settings/配下に対して行う（admin.integration.test.ts）。
 * フォルダーの確認と追加はcoordinatorの作業（apps/worker/.../export-add.integration.test.ts）。ここでは作業の行を作るまで。
 */

const holder = vi.hoisted(
  (): {
    db: Database | undefined;
    reconciles: number;
    tasks: number[];
    removed: string[];
    failEnqueue: boolean;
  } => ({ db: undefined, reconciles: 0, tasks: [], removed: [], failEnqueue: false }),
);
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./current-user', () => ({ getActorId: () => Promise.resolve(null) }));
vi.mock('./signals', () => ({
  signalReconcile: () => {
    holder.reconciles += 1;
  },
  signalSetupTask: (taskId: number) => {
    if (holder.failEnqueue) return Promise.reject(new Error('Redisに届かない'));
    holder.tasks.push(taskId);
    return Promise.resolve();
  },
  removeExportJobs: (targetId: number, mediaIds: readonly number[]) => {
    holder.removed.push(...mediaIds.map((id) => `${targetId}-${id}`));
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
  handle = createDb(pg.url, { max: 8 });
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
  await db.execute(
    sql`truncate table export_targets, setup_tasks, program_media, recordings, programs, channels restart identity cascade`,
  );
  holder.reconciles = 0;
  holder.tasks = [];
  holder.removed = [];
  holder.failEnqueue = false;
});

const body = (value: unknown) =>
  new Request('http://mirune.test/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
const params = (id: number | string) => ({ params: Promise.resolve({ id: String(id) }) });
const target = {
  name: 'NAS',
  dir: 'nas1',
  scope: 'kept',
  content: 'converted',
  fallback: true,
  layout: 'series',
  existing: true,
};

async function addTarget(over: Partial<typeof exportTargets.$inferInsert> = {}) {
  const [row] = await db
    .insert(exportTargets)
    .values({ name: 'NAS', dir: 'nas1', ...over })
    .returning();
  if (row === undefined) throw new Error('書き出し先を作れなかった');
  return row;
}

/** 局・番組・変換済みの実体を1つ作る */
async function addMedia(): Promise<{ programId: number; mediaId: number }> {
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: 3273601024,
      name: 'テスト局',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
    })
    .returning();
  if (channel === undefined) throw new Error('局を作れなかった');
  const programId = 327360102410001;
  const startAt = new Date(Date.now() - 86_400_000);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: channel.id,
      eventId: 1,
      startAt,
      endAt: new Date(startAt.getTime() + 3_600_000),
      durationMs: 3_600_000,
      name: '番組1',
    });
  const [media] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId,
        kind: 'converted',
        status: 'ready',
        path: '/archive/1.ts',
        sizeBytes: 100,
      }),
    )
    .returning({ id: programMedia.id });
  if (media === undefined) throw new Error('実体を作れなかった');
  return { programId, mediaId: media.id };
}

describe('バックアップ先の一覧と追加', () => {
  it('一覧は本数を数えて返す。なければ空', async () => {
    const empty = (await (await GET()).json()) as { targets: unknown[]; storeMode: string };
    expect(empty.targets).toEqual([]);
    expect(['convert', 'dr']).toContain(empty.storeMode);
    await addTarget();
    const listed = (await (await GET()).json()) as { targets: Record<string, unknown>[] };
    expect(listed.targets).toEqual([
      expect.objectContaining({ name: 'NAS', dir: 'nas1', done: 0, waiting: 0, failed: 0 }),
    ]);
  });

  it('追加は検査して作業の行を作り、録画サーバーに頼む。登録済みのフォルダーは409', async () => {
    expect((await POST(body({ ...target, name: '' }))).status).toBe(400);
    expect((await POST(body({ ...target, dir: '../etc' }))).status).toBe(400);
    expect((await POST(body({ ...target, name: 'あ'.repeat(41) }))).status).toBe(400);

    const response = await POST(body(target));
    expect(response.status).toBe(202);
    const { taskId } = (await response.json()) as { taskId: number };
    expect(holder.tasks).toEqual([taskId]);
    const [task] = await db.select().from(setupTasks);
    expect(task).toMatchObject({ kind: 'add-export', status: 'queued' });
    expect(task?.params).toMatchObject({
      target: { ...target, acceptUnmounted: false, acceptOtherMirune: false },
    });

    await addTarget();
    expect((await POST(body(target))).status).toBe(409);
  });

  it('フォルダーの確認を頼む。録画サーバーに頼めなければ502', async () => {
    const response = await scan();
    expect(response.status).toBe(202);
    const [task] = await db.select().from(setupTasks);
    expect(task?.kind).toBe('probe-export');
    holder.failEnqueue = true;
    expect((await scan()).status).toBe(502);
  });

  it('見積もりは入力を検査する', async () => {
    expect((await estimate(body({ scope: 'kept' }))).status).toBe(400);
    const response = await estimate(body({ scope: 'all', content: 'both', fallback: false }));
    expect(await response.json()).toEqual({ programs: 0, bytes: 0 });
  });
});

describe('バックアップ先の変更・削除・再実行', () => {
  it('変更は省いた欄を変えず、合図を送る。空の変更は400、ないものは404', async () => {
    const row = await addTarget();
    const patch = (id: number | string, value: unknown) =>
      PATCH(
        new Request('http://mirune.test/api', { method: 'PATCH', body: JSON.stringify(value) }),
        params(id),
      );
    expect((await patch(row.id, {})).status).toBe(400);
    expect((await patch(row.id, { scope: 'nope' })).status).toBe(400);
    expect((await patch(999, { enabled: false })).status).toBe(404);
    expect((await patch('abc', { enabled: false })).status).toBe(404);
    expect((await patch(row.id, { enabled: false, layout: 'flat' })).status).toBe(200);
    const [changed] = await db.select().from(exportTargets);
    expect(changed).toMatchObject({ enabled: false, layout: 'flat', name: 'NAS', scope: 'kept' });
    expect(holder.reconciles).toBe(1);
  });

  it('再実行は失敗した行のみ待ちに戻し、ジョブを消す', async () => {
    const row = await addTarget();
    const { programId, mediaId } = await addMedia();
    await db
      .insert(exportFiles)
      .values([
        { targetId: row.id, programId, mediaId, state: 'failed', attempts: 3, error: 'io' },
      ]);
    const response = await retry(new Request('http://mirune.test/api'), params(row.id));
    expect(await response.json()).toEqual({ count: 1 });
    const [file] = await db.select().from(exportFiles);
    expect(file).toMatchObject({ state: 'pending', attempts: 0, error: null });
    expect(holder.removed).toEqual([`${row.id}-${file?.mediaId}`]);
    expect((await retry(new Request('http://mirune.test/api'), params(999))).status).toBe(404);
  });

  it('削除は行を消して合図を送る。ないものは404', async () => {
    const row = await addTarget();
    expect((await DELETE(new Request('http://mirune.test/api'), params(row.id))).status).toBe(200);
    expect(await db.select().from(exportTargets)).toEqual([]);
    expect((await DELETE(new Request('http://mirune.test/api'), params(row.id))).status).toBe(404);
  });
});
