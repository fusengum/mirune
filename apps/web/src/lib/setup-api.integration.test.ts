import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  configRevisions,
  createDb,
  runMigrations,
  seed,
  setupTasks,
  settings,
  storages,
  tunerHosts,
  tuners,
} from '@mirune/shared/db';
import { completeSetup } from '@mirune/shared/domain';
import { type CurrentUser, toCurrentUser } from './users';
import { type TestService, startTestPostgres, ensureTestViewer } from '@mirune/shared/testing';
import type * as AdminModule from './admin';

/*
 * 初期設定のための書き換えのAPI（/api/setup/*）は、初期設定の完了後は受け付けない（409）。
 * 完了後は、設定画面のAPI（/api/settings/machines/*）で、マシンの追加、名前の変更、チューナーの検出、保存先の確認と追加、
 * チューナーの登録の保存ができる（docs/design/settings.md §10.6）。routeの関数を、本物のPostgres（testcontainers）で呼んで確かめる。
 */

const holder = vi.hoisted((): { db: Database | undefined; user: CurrentUser | null } => ({
  db: undefined,
  user: null,
}));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./current-user', () => ({
  getCurrentUser: () => Promise.resolve(holder.user),
  getActorId: () => Promise.resolve(holder.user?.id ?? null),
}));
// 保存先の自動の登録（storages/auto）が読む、置き場所のルート
vi.mock('./env', () => ({
  getEnv: () => ({
    MIRUNE_RING_ROOT: '/srv/mirune/ring',
    MIRUNE_ARCHIVE_ROOT: '/srv/mirune/archive',
  }),
}));
// 管理者の確認はadmin.integration.test.tsで確かめる。ここではrouteを直接呼ぶので、Proxyの確認と同じく通す
vi.mock('./admin', async (importOriginal) => ({
  ...(await importOriginal<typeof AdminModule>()),
  denyUnlessAdmin: () => Promise.resolve(null),
}));
vi.mock('./signals', () => ({
  signalSetupTask: () => Promise.resolve(),
  signalMirakcConfig: () => Promise.resolve(),
  cancelMirakcConfig: () => Promise.resolve(),
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let admin: CurrentUser;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 8 });
  db = handle.db;
  holder.db = db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  admin = toCurrentUser(await ensureTestViewer(db));
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  await db.execute(
    sql`truncate table config_revisions, channel_health, notifications, program_media, programs, channels, tuners, tuner_hosts, storages, workers, setup_tasks restart identity cascade`,
  );
  await db.delete(settings);
  await seed(db);
  holder.user = admin;
});

/* ---------- routeの呼び出し ---------- */

type Handler = (
  request: Request,
  context: { params: Promise<{ id: string }> },
) => Promise<Response>;

async function call(
  handler: Handler,
  method: string,
  body?: unknown,
  id = '0',
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handler(
    new Request('http://localhost/api', {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ id }) },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const setup = {
  hosts: () => import('../app/api/setup/hosts/route'),
  host: () => import('../app/api/setup/hosts/[id]/route'),
  hostTuners: () => import('../app/api/setup/hosts/[id]/tuners/route'),
  hostDetect: () => import('../app/api/setup/hosts/[id]/detect/route'),
  tuners: () => import('../app/api/setup/tuners/route'),
  draft: () => import('../app/api/setup/draft/route'),
  step: () => import('../app/api/setup/step/route'),
  scan: () => import('../app/api/setup/scan/route'),
  start: () => import('../app/api/setup/start/route'),
  storages: () => import('../app/api/setup/storages/route'),
  storage: () => import('../app/api/setup/storages/[id]/route'),
  probe: () => import('../app/api/setup/storages/probe/route'),
  storagesAuto: () => import('../app/api/setup/storages/auto/route'),
  task: () => import('../app/api/setup/tasks/[id]/route'),
  cardReader: () => import('../app/api/setup/card-reader/route'),
};
const machines = {
  hosts: () => import('../app/api/settings/machines/hosts/route'),
  host: () => import('../app/api/settings/machines/hosts/[id]/route'),
  hostDetect: () => import('../app/api/settings/machines/hosts/[id]/detect/route'),
  channelsRead: () => import('../app/api/settings/machines/hosts/[id]/channels/read/route'),
  channelsImport: () => import('../app/api/settings/machines/hosts/[id]/channels/import/route'),
  storages: () => import('../app/api/settings/machines/storages/route'),
  storage: () => import('../app/api/settings/machines/storages/[id]/route'),
  probe: () => import('../app/api/settings/machines/storages/probe/route'),
  change: () => import('../app/api/settings/machines/change/route'),
};

const remoteHost = {
  kind: 'mirakurun',
  displayName: 'チューナーPC',
  baseUrl: 'http://192.0.2.10:40772',
};
const tunerList = (role: 'timeshift' | 'unused') => ({
  preset: null,
  tuners: [{ name: 'q3-t1', band: 'gr', role, command: null, remoteIndex: 0 }],
});

async function completeInitialSetup(): Promise<void> {
  const { writeSetupState, readSetupState } = await import('./setup-state');
  await writeSetupState(
    db,
    completeSetup(await readSetupState(db), new Date('2026-11-08T00:00:00Z')),
  );
}

/** 確認の作業（probe-storage）が完了した状態にして、そのIDを返す */
async function finishProbe(taskId: number): Promise<void> {
  await db
    .update(setupTasks)
    .set({
      status: 'done',
      result: {
        kind: 'probe-storage',
        totalBytes: 1e12,
        freeBytes: 9e11,
        usedBytes: 1e11,
        writable: true,
      },
      finishedAt: new Date(),
    })
    .where(eq(setupTasks.id, taskId));
}

describe('初期設定の途中（完了していない）', () => {
  it('初期設定のAPIでマシン、チューナー、保存先を書き換えられる', async () => {
    const created = await call((await setup.hosts()).POST, 'POST', remoteHost);
    expect(created.status).toBe(201);
    const id = String(created.body.id);
    expect((await call((await setup.host()).PUT, 'PUT', { displayName: '改名' }, id)).status).toBe(
      200,
    );
    expect(
      (await call((await setup.hostTuners()).PUT, 'PUT', tunerList('timeshift'), id)).status,
    ).toBe(200);
    expect((await call((await setup.hostDetect()).POST, 'POST', undefined, id)).status).toBe(202);
    const probe = await call((await setup.probe()).POST, 'POST', {
      kind: 'ring',
      path: '/srv/mirune/ring/main',
    });
    expect(probe.status).toBe(202);
    await finishProbe(Number(probe.body.taskId));
    const added = await call((await setup.storages()).POST, 'POST', {
      kind: 'ring',
      path: '/srv/mirune/ring/main',
      taskId: probe.body.taskId,
    });
    expect(added.status).toBe(201);
    expect(
      (await call((await setup.storage()).DELETE, 'DELETE', undefined, String(added.body.id)))
        .status,
    ).toBe(200);
    expect((await call((await setup.host()).DELETE, 'DELETE', undefined, id)).status).toBe(200);
  });

  it('保存先の自動の登録：置き場所そのものの確認を頼み、済んだら録画先と保存先を登録する', async () => {
    const auto = (await setup.storagesAuto()).POST;
    const first = await call(auto, 'POST', {});
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      ring: { kind: 'ring', status: 'checking' },
      archive: { kind: 'archive', status: 'checking' },
    });
    const tasks = await db.select().from(setupTasks);
    expect(tasks.map((t) => t.kind)).toEqual(['probe-storage', 'probe-storage']);
    for (const task of tasks) await finishProbe(task.id);
    const second = await call(auto, 'POST', {});
    expect(second.body).toEqual({
      ring: { kind: 'ring', status: 'ready' },
      archive: { kind: 'archive', status: 'ready' },
    });
    expect((await db.select().from(storages)).map((s) => [s.kind, s.path]).sort()).toEqual([
      ['archive', '/srv/mirune/archive'],
      ['ring', '/srv/mirune/ring'],
    ]);
  });

  it('カードリーダーの確認：作業（check-card-reader）を積む。カードの値を入れる欄はない', async () => {
    const response = await call((await setup.cardReader()).POST, 'POST');
    expect(response.status).toBe(202);
    const [task] = await db
      .select()
      .from(setupTasks)
      .where(eq(setupTasks.id, Number(response.body.taskId)));
    expect(task).toMatchObject({ kind: 'check-card-reader', status: 'queued', params: {} });
  });

  it('ログインも管理者もなく、開いた人は誰でも進められる（利用者を読まないAPIは、利用者なしでも通る）', async () => {
    holder.user = null;
    const result = await call((await setup.hosts()).POST, 'POST', remoteHost);
    expect(result.status).toBeLessThan(400);
  });
});

describe('初期設定の完了後', () => {
  it('初期設定の書き換えのAPIはすべて409で断り、何も書き換えない', async () => {
    // 完了の前に、マシンとチューナーを用意する
    const created = await call((await setup.hosts()).POST, 'POST', remoteHost);
    const id = String(created.body.id);
    await call((await setup.hostTuners()).PUT, 'PUT', tunerList('unused'), id);
    await completeInitialSetup();
    const { readSetupState } = await import('./setup-state');
    const stateBefore = await readSetupState(db);

    const attempts: [string, Handler, string, unknown, string][] = [
      ['POST hosts', (await setup.hosts()).POST, 'POST', remoteHost, '0'],
      ['PUT hosts/:id', (await setup.host()).PUT, 'PUT', { displayName: '改名' }, id],
      ['DELETE hosts/:id', (await setup.host()).DELETE, 'DELETE', undefined, id],
      ['PUT hosts/:id/tuners', (await setup.hostTuners()).PUT, 'PUT', tunerList('timeshift'), id],
      ['POST hosts/:id/detect', (await setup.hostDetect()).POST, 'POST', undefined, id],
      [
        'PUT tuners',
        (await setup.tuners()).PUT,
        'PUT',
        {
          tuners: [],
          minReserve: { gr: 0, bsCs: 0 },
          deployment: { manageMirakcB: false, sharedMirakurun: false },
        },
        '0',
      ],
      ['PUT draft', (await setup.draft()).PUT, 'PUT', { channels: {} }, '0'],
      ['PUT step', (await setup.step()).PUT, 'PUT', { step: 2 }, '0'],
      ['POST scan', (await setup.scan()).POST, 'POST', { includeBsCs: false }, '0'],
      ['POST start', (await setup.start()).POST, 'POST', undefined, '0'],
      [
        'POST storages',
        (await setup.storages()).POST,
        'POST',
        { kind: 'ring', path: '/srv/mirune/ring/main', taskId: 1 },
        '0',
      ],
      ['DELETE storages/:id', (await setup.storage()).DELETE, 'DELETE', undefined, '1'],
      [
        'POST storages/probe',
        (await setup.probe()).POST,
        'POST',
        { kind: 'ring', path: '/srv/mirune/ring/main' },
        '0',
      ],
      ['POST storages/auto', (await setup.storagesAuto()).POST, 'POST', {}, '0'],
      ['POST card-reader', (await setup.cardReader()).POST, 'POST', undefined, '0'],
    ];
    for (const [label, handler, method, body, hostId] of attempts) {
      const result = await call(handler, method, body, hostId);
      expect({ label, status: result.status, error: result.body.error }).toEqual({
        label,
        status: 409,
        error: 'setup_completed',
      });
    }

    // 何も変わっていない
    const hostRows = await db.select().from(tunerHosts);
    expect(hostRows).toHaveLength(1);
    expect(hostRows[0]?.displayName).toBe('チューナーPC');
    const tunerRows = await db.select().from(tuners);
    expect(tunerRows.map((t) => t.role)).toEqual(['unused']);
    expect(await db.select().from(setupTasks)).toHaveLength(0);
    expect(await db.select().from(storages)).toHaveLength(0);
    expect(await db.select().from(configRevisions)).toHaveLength(0);
    expect(await readSetupState(db)).toEqual(stateBefore);
  });

  it('作業の進み具合の読み出し（GET）は完了後も通る', async () => {
    const probe = await call((await machines.probe()).POST, 'POST', {
      kind: 'ring',
      path: '/srv/mirune/ring/main',
    });
    await completeInitialSetup();
    const task = await call((await setup.task()).GET, 'GET', undefined, String(probe.body.taskId));
    expect(task.status).toBe(200);
  });

  it('設定画面のAPIで、マシンの追加、名前の変更、検出、保存先の確認と追加、チューナーの保存ができる', async () => {
    await completeInitialSetup();

    const created = await call((await machines.hosts()).POST, 'POST', remoteHost);
    expect(created.status).toBe(201);
    const id = String(created.body.id);
    expect(
      (await call((await machines.host()).PUT, 'PUT', { displayName: '二台目' }, id)).status,
    ).toBe(200);
    const detect = await call((await machines.hostDetect()).POST, 'POST', undefined, id);
    expect(detect.status).toBe(202);
    const [detectTask] = await db
      .select()
      .from(setupTasks)
      .where(eq(setupTasks.id, Number(detect.body.taskId)));
    expect(detectTask?.kind).toBe('detect-tuners');

    const probe = await call((await machines.probe()).POST, 'POST', {
      kind: 'archive',
      path: '/srv/mirune/archive/b',
    });
    expect(probe.status).toBe(202);
    await finishProbe(Number(probe.body.taskId));
    const added = await call((await machines.storages()).POST, 'POST', {
      kind: 'archive',
      path: '/srv/mirune/archive/b',
      taskId: probe.body.taskId,
      displayName: '予備',
    });
    expect(added.status).toBe(201);
    const [storage] = await db.select().from(storages);
    expect(storage).toMatchObject({ path: '/srv/mirune/archive/b', displayName: '予備' });

    // 名前の変更（専用のAPI）と、チューナーの保存（台数の検証を通すAPI）
    expect(
      (
        await call(
          (await machines.storage()).PUT,
          'PUT',
          { displayName: '予備2' },
          String(storage?.id),
        )
      ).status,
    ).toBe(200);
    const saved = await call((await machines.change()).POST, 'POST', {
      change: { type: 'replace_tuners', hostId: Number(id), ...tunerList('unused') },
      applyMode: 'now',
    });
    expect(saved.status).toBe(200);
    expect((await db.select().from(tuners)).map((t) => t.name)).toEqual(['q3-t1']);
  });

  it('局の取り込み：読む作業と、放送の種類を選んだ取り込みの作業を積む。種類がなければ400', async () => {
    await completeInitialSetup();
    const created = await call((await machines.hosts()).POST, 'POST', remoteHost);
    const id = String(created.body.id);

    const read = await call((await machines.channelsRead()).POST, 'POST', undefined, id);
    expect(read.status).toBe(202);
    const [readTask] = await db
      .select()
      .from(setupTasks)
      .where(eq(setupTasks.id, Number(read.body.taskId)));
    expect(readTask).toMatchObject({ kind: 'read-channels', params: { hostId: Number(id) } });

    const imported = await call(
      (await machines.channelsImport()).POST,
      'POST',
      { types: ['BS', 'BS', 'CS'] },
      id,
    );
    expect(imported.status).toBe(202);
    const [importTask] = await db
      .select()
      .from(setupTasks)
      .where(eq(setupTasks.id, Number(imported.body.taskId)));
    expect(importTask).toMatchObject({
      kind: 'import-channels',
      params: { hostId: Number(id), types: ['BS', 'CS'] },
    });

    for (const body of [{ types: [] }, { types: ['SKY'] }, {}]) {
      expect((await call((await machines.channelsImport()).POST, 'POST', body, id)).status).toBe(
        400,
      );
    }
    expect((await call((await machines.channelsRead()).POST, 'POST', undefined, 'x')).status).toBe(
      404,
    );
  });
});

describe('設定済みの環境（完了の印がなく、全録している局がある）', () => {
  it('完了とみなして、初期設定のAPIを断る', async () => {
    const { channels } = await import('@mirune/shared/db');
    await db.insert(channels).values({
      networkId: 32738,
      serviceId: 1040,
      mirakcServiceId: 3273801040,
      name: '日テレ１',
      type: 'GR',
      channel: '25',
      transportGroup: 'GR25',
      remoteControlKeyId: 4,
      sortOrder: 1,
      timeshiftEnabled: true,
    });
    const result = await call((await setup.hosts()).POST, 'POST', remoteHost);
    expect(result).toMatchObject({ status: 409, body: { error: 'setup_completed' } });
  });
});
