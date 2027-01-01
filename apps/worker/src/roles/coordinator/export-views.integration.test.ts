import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  estimateExportCopy,
  exportFiles,
  exportTargets,
  insertKeep,
  jobs,
  loadActiveExports,
  loadExportTargetSummaries,
  loadProgramExportStates,
  resetExportFiles,
  updateExportTarget,
  users,
} from '@mirune/shared/db';
import { jobIds } from '@mirune/shared/queue';
import { type World, startWorld } from '../../testing/world';

/*
 * 設定の画面・処理の状況・番組の詳細が読む、録画の書き出しの要約（@mirune/shared/dbのexport-targets）。
 * 本物のPostgresで、本数の数え方（直近30日、コピー中はジョブが実行中のもののみ）を確かめる。
 */

const DAY = 86_400_000;
let world: World;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.db.delete(exportTargets);
  await world.reset();
});

async function target(name: string, dir: string) {
  const [row] = await world.db.insert(exportTargets).values({ name, dir }).returning();
  if (row === undefined) throw new Error('書き出し先を作れなかった');
  return row;
}

async function file(
  targetId: number,
  state: (typeof exportFiles.$inferInsert)['state'],
  over: Partial<typeof exportFiles.$inferInsert> = {},
) {
  const media = await world.addConverted({ name: `番組${state}`, sizeBytes: 100 });
  await world.db.insert(exportFiles).values({
    targetId,
    programId: media.programId,
    mediaId: media.mediaId,
    state,
    ...over,
  });
  return media;
}

describe('録画の書き出しの要約', () => {
  it('書き出し先ごとの本数、済みの大きさ、直近30日の自動削除とコピーし直し', async () => {
    const now = new Date();
    const nas = await target('NAS', 'nas1');
    const other = await target('別のNAS', 'nas2');
    await file(nas.id, 'done', { sizeBytes: 100, exportedAt: new Date(now.getTime() - DAY) });
    await file(nas.id, 'done', {
      sizeBytes: 50,
      exportedAt: now,
      recopiedAt: new Date(now.getTime() - 2 * DAY),
    });
    await file(nas.id, 'pending');
    await file(nas.id, 'failed');
    await file(nas.id, 'missed', { updatedAt: new Date(now.getTime() - DAY) });
    await file(nas.id, 'missed', { updatedAt: new Date(now.getTime() - 40 * DAY) });
    await file(other.id, 'lost');

    const [first, second] = await loadExportTargetSummaries(world.db, now);
    expect(first).toMatchObject({
      target: { id: nas.id },
      counts: { done: 2, pending: 1, failed: 1, missed: 2, lost: 0 },
      doneBytes: 150,
      missedRecent: 1,
      recopiedRecent: 1,
    });
    expect(first?.lastExportedAt?.getTime()).toBe(now.getTime());
    expect(second).toMatchObject({ counts: { lost: 1, done: 0 }, lastExportedAt: null });
  });

  it('コピー中は、ジョブが実行中のもののみ数え、進み具合を添える', async () => {
    const nas = await target('NAS', 'nas1');
    const running = await file(nas.id, 'copying');
    await file(nas.id, 'copying'); // ジョブが終わり、記録の書き換えを待つ行
    await world.db.insert(jobs).values({
      kind: 'export',
      queue: 'export',
      bullmqJobId: jobIds.export(nas.id, running.mediaId),
      state: 'active',
      metrics: { progress: { percent: 42.7 } },
    });
    expect(await loadActiveExports(world.db)).toEqual([
      expect.objectContaining({
        targetName: 'NAS',
        mediaId: running.mediaId,
        broadcast: false,
        percent: 42,
      }),
    ]);
  });

  it('番組の詳細の状態：書き出し先がなければnull、書き出し先ごとに失敗・待ちを先に出す', async () => {
    const media = await world.addConverted({ name: '番組' });
    expect(await loadProgramExportStates(world.db, media.programId)).toBeNull();
    const nas = await target('NAS', 'nas1');
    expect(await loadProgramExportStates(world.db, media.programId)).toEqual([]);
    await world.db.insert(exportFiles).values({
      targetId: nas.id,
      programId: media.programId,
      mediaId: media.mediaId,
      state: 'done',
    });
    expect(await loadProgramExportStates(world.db, media.programId)).toEqual([
      { targetName: 'NAS', state: 'done' },
    ]);
    const other = await target('別のNAS', 'nas2');
    await world.db.insert(exportFiles).values({
      targetId: other.id,
      programId: media.programId,
      mediaId: media.mediaId,
      state: 'failed',
    });
    expect(await loadProgramExportStates(world.db, media.programId)).toEqual([
      { targetName: 'NAS', state: 'done' },
      { targetName: '別のNAS', state: 'failed' },
    ]);
  });

  it('見積もりは残した番組のみを数え、再実行は失敗した行のみを待ちに戻す', async () => {
    const [user] = await world.db
      .insert(users)
      .values({ login: 'keeper@example.com', displayName: '残す人' })
      .returning();
    const kept = await world.addConverted({ name: '残した番組', sizeBytes: 300 });
    await insertKeep(world.db, { programId: kept.programId, userId: user?.id ?? 0 });
    await world.addConverted({ name: '残していない番組', sizeBytes: 700 });
    const base = { content: 'converted', fallback: true } as const;
    expect(await estimateExportCopy(world.db, { ...base, scope: 'kept' }, 'convert')).toEqual({
      programs: 1,
      bytes: 300,
    });
    expect(await estimateExportCopy(world.db, { ...base, scope: 'all' }, 'convert')).toEqual({
      programs: 2,
      bytes: 1000,
    });

    const nas = await target('NAS', 'nas1');
    const failed = await file(nas.id, 'failed', { attempts: 3, error: 'io' });
    await file(nas.id, 'done');
    expect(
      await resetExportFiles(world.db, nas.id, { states: ['failed'], programId: null }),
    ).toEqual([failed.mediaId]);
    expect(await updateExportTarget(world.db, nas.id, { enabled: false })).toMatchObject({
      enabled: false,
      name: 'NAS',
    });
    expect(await updateExportTarget(world.db, 999_999, { enabled: false })).toBeNull();
  });
});
