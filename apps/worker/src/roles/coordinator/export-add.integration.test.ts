import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { exportTargets, setupTasks } from '@mirune/shared/db';
import type { SetupTaskParams } from '@mirune/shared/domain';
import { type ExportTargets, createExportTargets } from '../../adapters/export-target';
import { type World, startWorld } from '../../testing/world';
import { runSetupTask } from './setup';

/*
 * 設定の画面からの、録画の書き出し先の確認（probe-export）と追加（add-export）。
 * 書き出し先は一時ディレクトリで、目印の確認と書き込みは本物の子プロセスで行う。
 * 一時ディレクトリはどれも同じファイルシステムにあるので、マウントがない（sameFs）として扱われる。
 */

const INSTALL_ID = 'test-install';
let world: World;
let exportDir: string;
let adapter: ExportTargets;

beforeAll(async () => {
  world = await startWorld();
  exportDir = join(world.base, 'export-add');
  adapter = createExportTargets({ exportDir });
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.db.delete(exportTargets);
  await world.db.delete(setupTasks);
  await world.reset();
  await rm(exportDir, { recursive: true, force: true });
  for (const dir of ['nas1', 'nas2', 'nas3', '.hidden']) {
    await mkdir(join(exportDir, dir), { recursive: true });
  }
});

const deps = (withTargets = true) =>
  world.deps(withTargets ? { exportTargets: adapter, installId: INSTALL_ID } : {});

async function run(params: SetupTaskParams, withTargets = true) {
  const { kind, ...rest } = params;
  const [row] = await world.db
    .insert(setupTasks)
    .values({ kind, params: rest })
    .returning({ id: setupTasks.id });
  if (row === undefined) throw new Error('作業の行');
  await runSetupTask(deps(withTargets), row.id);
  const [task] = await world.db.select().from(setupTasks).where(eq(setupTasks.id, row.id));
  if (task === undefined) throw new Error('作業の行がない');
  return task;
}

const input = (over: Partial<Extract<SetupTaskParams, { kind: 'add-export' }>['target']> = {}) => ({
  name: 'NAS',
  dir: 'nas2',
  scope: 'kept' as const,
  content: 'converted' as const,
  fallback: true,
  layout: 'series' as const,
  existing: true,
  acceptUnmounted: true,
  acceptOtherMirune: false,
  ...over,
});

describe('書き出し先のフォルダーの確認（probe-export）', () => {
  it('直下のフォルダーを名前の順に、目印と登録の有無を添えて返す。隠しフォルダーは出さない', async () => {
    const [registered] = await world.db
      .insert(exportTargets)
      .values({ name: '登録済み', dir: 'nas1' })
      .returning();
    if (registered === undefined) throw new Error('書き出し先を作れなかった');
    await adapter.mark('nas1', { installId: INSTALL_ID, target: registered.uuid });
    await adapter.mark('nas3', { installId: 'another-install', target: 'x' });

    const task = await run({ kind: 'probe-export' });
    expect(task.status).toBe('done');
    expect(task.result).toMatchObject({
      kind: 'probe-export',
      available: true,
      folders: [
        { dir: 'nas1', state: 'ok', marker: 'this', targetId: registered.id, sameFs: true },
        { dir: 'nas2', state: 'ok', marker: 'none', targetId: null, sameFs: true },
        { dir: 'nas3', state: 'ok', marker: 'other', targetId: null, sameFs: true },
      ],
    });
    const folders = (task.result as { folders: { freeBytes: number | null }[] }).folders;
    expect(folders.every((f) => typeof f.freeBytes === 'number')).toBe(true);
  });

  it('書き出し用の置き場所がない構成では、空の一覧と「使えない」を返す', async () => {
    const task = await run({ kind: 'probe-export' }, false);
    expect(task.result).toEqual({ kind: 'probe-export', available: false, folders: [] });
  });
});

describe('書き出し先の追加（add-export）', () => {
  it('行を作って目印を書く。すでにある番組を対象にするときはstart_fromを空にする', async () => {
    const task = await run({ kind: 'add-export', target: input() });
    expect(task.status).toBe('done');
    const [target] = await world.db.select().from(exportTargets);
    expect(task.result).toEqual({ kind: 'add-export', targetId: target?.id });
    expect(target).toMatchObject({ name: 'NAS', dir: 'nas2', startFrom: null, state: 'ok' });
    expect(target?.totalBytes).toBeGreaterThan(0);
    expect(await adapter.check('nas2')).toMatchObject({
      exists: true,
      marker: { installId: INSTALL_ID, target: target?.uuid },
    });
  });

  it('すでにある番組を対象にしないときは、start_fromを今にする', async () => {
    await run({ kind: 'add-export', target: input({ existing: false }) });
    const [target] = await world.db.select().from(exportTargets);
    expect(target?.startFrom).toBeInstanceOf(Date);
  });

  it('確認していない注意（マウントがない・別のMirune）があれば追加しない', async () => {
    const unmounted = await run({
      kind: 'add-export',
      target: input({ acceptUnmounted: false }),
    });
    expect(unmounted.status).toBe('failed');
    expect(unmounted.result).toEqual({ kind: 'failed', reason: 'export_unmounted' });

    await adapter.mark('nas3', { installId: 'another-install', target: 'x' });
    const other = await run({ kind: 'add-export', target: input({ dir: 'nas3' }) });
    expect(other.result).toEqual({ kind: 'failed', reason: 'export_other_mirune' });
    expect(await world.db.select().from(exportTargets)).toEqual([]);

    const accepted = await run({
      kind: 'add-export',
      target: input({ dir: 'nas3', acceptOtherMirune: true }),
    });
    expect(accepted.status).toBe('done');
  });

  it('登録済み・見つからないフォルダー、置き場所がない構成は、種類を付けて失敗にする', async () => {
    await run({ kind: 'add-export', target: input() });
    const twice = await run({ kind: 'add-export', target: input({ name: '2つめ' }) });
    expect(twice.result).toEqual({ kind: 'failed', reason: 'export_registered' });

    const gone = await run({ kind: 'add-export', target: input({ dir: 'nas9' }) });
    expect(gone.result).toEqual({ kind: 'failed', reason: 'export_not_found' });

    const unavailable = await run({ kind: 'add-export', target: input({ dir: 'nas1' }) }, false);
    expect(unavailable.result).toEqual({ kind: 'failed', reason: 'export_unavailable' });
    expect(await world.db.select().from(exportTargets)).toHaveLength(1);
  });
});
