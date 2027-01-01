import { readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  type Viewer,
  createDb,
  createViewer,
  listViewers,
  runMigrations,
  seed,
  settings,
  users,
} from '@mirune/shared/db';
import { DEFAULT_SETUP_STATE } from '@mirune/shared/domain';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';

/*
 * 管理者と標準ユーザー（docs/design/users.md §20）：管理者だけの操作をサーバーで断ること（設定のAPIの入口、ユーザーの管理）、
 * 管理者はPINが必須なこと、最後の管理者を外せないこと、PINのない管理者（移行の直後）の扱いを、本物のPostgresで確かめる。
 */

const holder = vi.hoisted((): { db: Database | undefined } => ({ db: undefined }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./env', () => ({ getEnv: () => ({ MIRUNE_STREAMER_URL: 'http://worker:9100' }) }));
vi.mock('./streamer', () => ({ deleteStreamerCapture: () => Promise.resolve() }));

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
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

const { checkAdmin, isAdminOnlyRequest } = await import('./admin');
const { forgetCurrentUser } = await import('./current-user');
const { ensureViewerKey, forgetViewerKey, forgetViewers, hashPin } = await import('./viewers');
const { issueViewerToken } = await import('./viewer-cookie');
const api = await import('./viewers-api');
const taskRoute = await import('../app/api/setup/tasks/[id]/route');
const { createSetupTask } = await import('./setup');
const { writeSetupState } = await import('./setup-state');

const request = (body: unknown, cookie?: string, method = 'POST'): Request =>
  new Request('http://192.0.2.10:8730/api/viewers', {
    method,
    headers: { 'content-type': 'application/json', ...(cookie === undefined ? {} : { cookie }) },
    body: JSON.stringify(body),
  });

async function make(
  name: string,
  options: { admin?: boolean; pin?: string | null } = {},
): Promise<Viewer> {
  const pin = options.pin === undefined ? (options.admin === true ? '1234' : null) : options.pin;
  const result = await createViewer(db, {
    name,
    color: 'blue',
    pinHash: pin === null ? null : await hashPin(pin),
    role: options.admin === true ? 'admin' : 'standard',
  });
  if (!result.ok) throw new Error(result.error);
  forgetViewers();
  return result.viewer;
}

/** その人の印（Cookieヘッダー）。印の鍵は試験の中で作る */
async function cookieFor(viewer: Viewer): Promise<string> {
  const key = await ensureViewerKey(db);
  const [fresh] = (await listViewers(db)).filter((v) => v.id === viewer.id);
  return `mirune-viewer=${issueViewerToken(key, fresh ?? viewer)}`;
}
const tokenOf = (cookie: string): string => cookie.replace('mirune-viewer=', '');

beforeEach(async () => {
  await db.delete(users);
  await db.delete(settings);
  await seed(db);
  forgetCurrentUser();
  forgetViewerKey();
  delete (globalThis as { miruneViewerLimiter?: unknown }).miruneViewerLimiter;
});

describe('設定のAPIの入口（checkAdmin）', () => {
  it('ユーザーが0人のあいだ（初期設定）は通す', async () => {
    expect(await checkAdmin(undefined, db)).toEqual({ ok: true, viewer: null });
  });

  it('管理者は通し、標準ユーザーは403、印のない要求は401', async () => {
    const admin = await make('はるか', { admin: true });
    const standard = await make('そら');
    expect((await checkAdmin(tokenOf(await cookieFor(admin)), db)).ok).toBe(true);
    expect(await checkAdmin(tokenOf(await cookieFor(standard)), db)).toEqual({
      ok: false,
      status: 403,
      error: 'admin_required',
    });
    expect(await checkAdmin(undefined, db)).toEqual({
      ok: false,
      status: 401,
      error: 'viewer_required',
    });
  });

  it('役割を変えると、使い回しを待たずにすぐ効く', async () => {
    const admin = await make('はるか', { admin: true });
    const other = await make('そら', { admin: true, pin: '5678' });
    const cookie = tokenOf(await cookieFor(other));
    expect((await checkAdmin(cookie, db)).ok).toBe(true);
    const demoted = await api.handleUpdateViewer(
      request({ role: 'standard' }, await cookieFor(admin), 'PATCH'),
      String(other.id),
    );
    expect(demoted.status).toBe(200);
    expect(await checkAdmin(cookie, db)).toMatchObject({ ok: false, status: 403 });
  });

  it('PINのない管理者（移行の直後）は、PINを設定するまで断る。選ぶと、PINの設定を求められる', async () => {
    const legacy = await make('はるか', { admin: true, pin: null }).catch(async () => {
      // 作成では管理者にPINが必須。移行の直後の形は行を直接書き換えて作る
      const row = await make('はるか');
      await db.update(users).set({ role: 'admin' });
      forgetViewers();
      return row;
    });
    expect(await checkAdmin(undefined, db)).toEqual({
      ok: false,
      status: 403,
      error: 'admin_pin_required',
    });
    const selected = await api.handleSelectViewer(request({}), String(legacy.id));
    expect(selected.status).toBe(200);
    expect(await selected.json()).toMatchObject({ pinSetupRequired: true });
    // 自分のPINは設定できる。設定すると管理者の操作が通る
    const cookie = `mirune-viewer=${(selected.headers.get('set-cookie') ?? '').split(';')[0]?.split('=')[1] ?? ''}`;
    const set = await api.handleUpdateViewer(
      request({ pin: '1234' }, cookie, 'PATCH'),
      String(legacy.id),
    );
    expect(set.status).toBe(200);
    expect((await checkAdmin(tokenOf(await cookieFor(legacy)), db)).ok).toBe(true);
  });
});

describe('ユーザーの管理のAPI', () => {
  it('標準ユーザーは、ほかの人の変更・役割の変更・追加・削除が403', async () => {
    const admin = await make('はるか', { admin: true });
    const standard = await make('そら');
    const cookie = await cookieFor(standard);
    const other = String(admin.id);
    const own = String(standard.id);
    expect(
      (await api.handleUpdateViewer(request({ name: 'あ' }, cookie, 'PATCH'), other)).status,
    ).toBe(403);
    expect(
      (await api.handleUpdateViewer(request({ role: 'admin' }, cookie, 'PATCH'), own)).status,
    ).toBe(403);
    expect(
      (await api.handleCreateViewer(request({ name: 'あ', color: 'red' }, cookie))).status,
    ).toBe(403);
    expect(
      (await api.handleDeleteViewer(request({ how: 'move' }, cookie, 'DELETE'), other)).status,
    ).toBe(403);
    expect(await listViewers(db)).toHaveLength(2);
    // 自分の名前・色は変えられる
    expect(
      (
        await api.handleUpdateViewer(
          request({ name: 'そらさん', color: 'red' }, cookie, 'PATCH'),
          own,
        )
      ).status,
    ).toBe(200);
  });

  it('管理者は、ほかの人の名前・色・役割を変え、PINを解除できる。新しいPINは付けられない', async () => {
    const admin = await make('はるか', { admin: true });
    const target = await make('そら', { pin: '9999' });
    const cookie = await cookieFor(admin);
    const id = String(target.id);
    expect(
      (await api.handleUpdateViewer(request({ name: 'そらさん' }, cookie, 'PATCH'), id)).status,
    ).toBe(200);
    expect(
      (await api.handleUpdateViewer(request({ pin: '1111' }, cookie, 'PATCH'), id)).status,
    ).toBe(400);
    const reset = await api.handleUpdateViewer(request({ pin: null }, cookie, 'PATCH'), id);
    expect(reset.status).toBe(200);
    expect(await reset.json()).toMatchObject({ viewer: { hasPin: false } });
  });

  it('PINのない人は管理者にできない。PINを付けながらなら管理者にできる', async () => {
    const admin = await make('はるか', { admin: true });
    const target = await make('そら');
    const cookie = await cookieFor(admin);
    const id = String(target.id);
    const refused = await api.handleUpdateViewer(request({ role: 'admin' }, cookie, 'PATCH'), id);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'pin_required' });
    const promoted = await api.handleUpdateViewer(
      request({ role: 'admin', pin: '2222' }, cookie, 'PATCH'),
      id,
    );
    expect(promoted.status).toBe(200);
    expect(await promoted.json()).toMatchObject({ viewer: { isAdmin: true, hasPin: true } });
    // 管理者を足すときもPINが必須
    expect(
      (await api.handleCreateViewer(request({ name: 'あ', color: 'red', role: 'admin' }, cookie)))
        .status,
    ).toBe(400);
  });

  it('管理者は自分のPINをなくせない', async () => {
    const admin = await make('はるか', { admin: true });
    const response = await api.handleUpdateViewer(
      request({ pin: null, currentPin: '1234' }, await cookieFor(admin), 'PATCH'),
      String(admin.id),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'pin_required' });
  });

  it('最後の管理者は、解除も削除もできない（409）', async () => {
    const admin = await make('はるか', { admin: true });
    const standard = await make('そら');
    const cookie = await cookieFor(admin);
    const demote = await api.handleUpdateViewer(
      request({ role: 'standard', currentPin: '1234' }, cookie, 'PATCH'),
      String(admin.id),
    );
    expect(demote.status).toBe(409);
    expect(await demote.json()).toEqual({ error: 'last_admin' });
    const del = await api.handleDeleteViewer(
      request({ how: 'move' }, cookie, 'DELETE'),
      String(admin.id),
    );
    expect(del.status).toBe(409);
    expect(await del.json()).toEqual({ error: 'last_admin' });
    // 標準ユーザーは消せる
    expect(
      (
        await api.handleDeleteViewer(
          request({ how: 'move' }, cookie, 'DELETE'),
          String(standard.id),
        )
      ).status,
    ).toBe(200);
    expect((await listViewers(db)).map((v) => v.role)).toEqual(['admin']);
  });
});

describe('管理者だけのAPIの範囲（isAdminOnlyRequest）', () => {
  it('設定の読み取りと変更は対象、ユーザーごとの設定・予約などは対象外', () => {
    expect(isAdminOnlyRequest('/api/settings/notify')).toBe(true);
    expect(isAdminOnlyRequest('/api/settings/data-broadcast')).toBe(true);
    expect(isAdminOnlyRequest('/api/settings/machines/hosts')).toBe(true);
    expect(isAdminOnlyRequest('/api/settings/access/password')).toBe(true);
    expect(isAdminOnlyRequest('/api/detached-rings/purge')).toBe(true);
    expect(isAdminOnlyRequest('/api/detached-rings')).toBe(true);
    expect(isAdminOnlyRequest('/api/me/resolution')).toBe(false);
    expect(isAdminOnlyRequest('/api/reservations')).toBe(false);
    expect(isAdminOnlyRequest('/api/caption-fonts/gothic')).toBe(false);
  });

  it('/api/settings の下のどのroute.tsも対象になる（足したAPIが守りから漏れない）', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'api');
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (entry === 'route.ts') found.push(`/api/${relative(root, dirname(path))}`);
      }
    };
    walk(join(root, 'settings'));
    expect(found.length).toBeGreaterThan(20);
    for (const route of found) {
      expect(isAdminOnlyRequest(route.replace(/\\/g, '/'))).toBe(true);
    }
  });
});

describe('初期設定の作業の結果（/api/setup/tasks/[id]）', () => {
  const read = (id: number, cookie?: string) =>
    taskRoute.GET(
      new Request(`http://192.0.2.10:8730/api/setup/tasks/${id}`, {
        headers: cookie === undefined ? {} : { cookie },
      }),
      { params: Promise.resolve({ id: String(id) }) },
    );

  it('初期設定の完了後は管理者のみ。標準ユーザーは403、印のない要求は401', async () => {
    const admin = await make('はるか', { admin: true });
    const standard = await make('そら');
    const task = await createSetupTask(
      db,
      admin.id,
      { kind: 'detect-tuners', hostId: 1 },
      { enqueue: () => Promise.resolve() },
    );
    await writeSetupState(db, {
      ...DEFAULT_SETUP_STATE,
      status: 'completed',
      completedAt: new Date(0).toISOString(),
    });
    expect((await read(task.id, await cookieFor(standard))).status).toBe(403);
    expect((await read(task.id)).status).toBe(401);
    expect((await read(task.id, await cookieFor(admin))).status).toBe(200);
  });

  it('初期設定のあいだ（ユーザーが0人）は、印なしでも読める', async () => {
    const task = await createSetupTask(
      db,
      null,
      { kind: 'detect-tuners', hostId: 1 },
      { enqueue: () => Promise.resolve() },
    );
    expect((await read(task.id)).status).toBe(200);
  });
});
