import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { notifications, writeSetting } from '@mirune/shared/db';
import { backupFileName, notificationTitle } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import { createStorageMarkerGuard } from '../../adapters/storage-marker';
import { type World, startWorld } from '../../testing/world';
import { pino } from 'pino';
import { createCoordinator } from './coordinator';
import { backupFailureMessage, runBackup, scheduleCatchUp } from './backup';
import { tryAcquireLock } from './lock';

/*
 * 毎日のバックアップの仕事（coordinator）：取る、世代を整理する、無効なら飛ばす、同時に1つ、失敗したら通知する、
 * 起動時の追いつき。pg_dump・pg_restoreは、postgres:16のイメージの中のコマンドに差し替える（testing/pg-docker.mjs）。
 */

const wrapper = fileURLToPath(new URL('../../testing/pg-docker.mjs', import.meta.url));

let world: World;
let tools: { pgDump: string; pgRestore: string };
let dir: string;

const jst = (y: number, mo: number, d: number, h = 3, mi = 30, s = 0): Date =>
  new Date(Date.UTC(y, mo - 1, d, h, mi, s) - 9 * 3_600_000);

beforeAll(async () => {
  world = await startWorld();
  const bin = join(world.base, 'bin');
  await mkdir(bin);
  for (const tool of ['pg_dump', 'pg_restore']) {
    const path = join(bin, tool);
    await writeFile(path, `#!/bin/sh\nexec node ${JSON.stringify(wrapper)} ${tool} "$@"\n`);
    await chmod(path, 0o755);
  }
  tools = { pgDump: join(bin, 'pg_dump'), pgRestore: join(bin, 'pg_restore') };
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  dir = join(world.base, `backup-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir);
});

const deps = (
  over: { tools?: typeof tools | { pgDump: null; pgRestore: null }; dir?: string; now?: Date } = {},
) =>
  world.deps({
    now: () => over.now ?? jst(2026, 11, 8, 3, 30),
    backup: {
      dir: over.dir ?? dir,
      databaseUrl: world.databaseUrl,
      tools: over.tools ?? tools,
    },
  });

describe('runBackup', () => {
  it('1本取って、世代を整理する（古い分を消す）', async () => {
    for (let i = 1; i <= 60; i += 1) {
      await writeFile(join(dir, backupFileName(jst(2026, 11, 8 - i))), 'old');
    }
    const result = await runBackup(deps(), 'scheduled');
    expect(result.created?.name).toBe('mirune-20261108-033000.dump');
    expect(result.failure).toBeNull();
    // 日ごと7（今日を含む）と、今週より前の4週
    expect(result.rotation?.kept).toHaveLength(11);
    const names = (await readdir(dir)).sort();
    expect(names).toHaveLength(11);
    expect(names).toContain('mirune-20261108-033000.dump');
    expect(await world.db.select().from(notifications)).toHaveLength(0);
  }, 120_000);

  it('設定で世代の数を変えられる', async () => {
    await writeSetting(world.db, 'backup.keep_daily', 2);
    await writeSetting(world.db, 'backup.keep_weekly', 0);
    for (let i = 1; i <= 5; i += 1) {
      await writeFile(join(dir, backupFileName(jst(2026, 11, 8 - i))), 'old');
    }
    const result = await runBackup(deps(), 'scheduled');
    expect(result.rotation?.kept).toHaveLength(2);
  }, 120_000);

  it('設定で無効なら定期は飛ばす。何も作らない', async () => {
    await writeSetting(world.db, 'backup.enabled', false);
    const result = await runBackup(deps(), 'scheduled');
    expect(result.skipped).toBe('disabled');
    expect(await readdir(dir)).toEqual([]);
  });

  it('バックアップの置き場の目印がなければ、この回を飛ばす（何も作らず、失敗の通知も出さない）。現れたら取る', async () => {
    const guard = createStorageMarkerGuard({
      kinds: ['backup'],
      roots: { ring: world.ringRoot, archive: world.archiveRoot, backup: dir },
      cacheMs: 0,
    });
    const withGuard = { ...deps(), storageGuard: guard };
    const result = await runBackup(withGuard, 'scheduled');
    expect(result).toMatchObject({ skipped: 'storage-missing', created: null, failure: null });
    expect(await readdir(dir)).toEqual([]);
    expect(await world.db.select().from(notifications)).toHaveLength(0);

    await writeFile(join(dir, '.mirune-storage'), 'mirune_storage=1\n');
    expect((await runBackup(withGuard, 'scheduled')).created).not.toBeNull();
  }, 120_000);

  it('別のバックアップが動いている間は飛ばす', async () => {
    const lock = await tryAcquireLock(world.redis, 'other', 60_000, redisKeys.backupLock);
    expect(lock).not.toBeNull();
    const result = await runBackup(deps(), 'scheduled');
    expect(result.skipped).toBe('locked');
    await lock?.release();
    expect((await runBackup(deps(), 'scheduled')).created).not.toBeNull();
  }, 120_000);

  it('失敗したら通知に記録する（ですます調、内部の言葉なし）。古いバックアップは減らさない', async () => {
    await writeFile(join(dir, backupFileName(jst(2026, 11, 7))), 'previous');
    const result = await runBackup(deps({ tools: { pgDump: null, pgRestore: null } }), 'scheduled');
    expect(result.failure?.kind).toBe('tool_missing');
    expect(await readdir(dir)).toEqual([backupFileName(jst(2026, 11, 7))]);
    const rows = await world.db
      .select()
      .from(notifications)
      .where(eq(notifications.kind, 'backup_failed'));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.severity).toBe('error');
    expect(rows[0]?.message).toBe(backupFailureMessage('tool_missing'));
    expect(notificationTitle('backup_failed')).toBe('設定と番組情報のバックアップに失敗しました');
  });

  it('保存先に書けないときは、保存先の案内で通知する', async () => {
    const file = join(world.base, 'a-file');
    await writeFile(file, 'x');
    const result = await runBackup(deps({ dir: file }), 'scheduled');
    expect(result.failure?.kind).toBe('directory');
    const [row] = await world.db.select().from(notifications);
    expect(row?.message).toContain('保存先に書き込めませんでした');
  });

  it('バックアップの設定がなければ何もしない', async () => {
    const result = await runBackup(world.deps(), 'scheduled');
    expect(result.skipped).toBe('not-configured');
  });
});

describe('通知の文言', () => {
  const kinds = [
    'tool_missing',
    'directory',
    'space',
    'dump',
    'verify',
    'restore',
    'not_found',
  ] as const;

  it('ですます調で閉じ、何が起きたか → 影響 → 確認の順。内部の言葉を出さない', () => {
    for (const kind of kinds) {
      const text = backupFailureMessage(kind);
      expect(text).toMatch(/(ます|ください)。$/);
      expect(text).toContain('古いバックアップの時点までしか復元できません');
      expect(text).not.toMatch(/pg_dump|pg_restore|Postgres|DB|ring|mirakc|dump|ジョブ|キュー/i);
    }
    expect(notificationTitle('backup_failed')).not.toMatch(/DB|dump/i);
  });
});

describe('scheduleCatchUp（起動時の追いつき）', () => {
  it('バックアップがなければ追いつきを頼む。直近にあれば頼まない', async () => {
    expect(await scheduleCatchUp(deps())).toBe(true);
    const job = await world.queues.backup.getJob('backup-catch-up');
    expect(job).toBeDefined();
    await job?.remove();

    await writeFile(join(dir, backupFileName(jst(2026, 11, 8, 1, 0))), 'recent');
    expect(await scheduleCatchUp(deps())).toBe(false);
  });

  it('最新が26時間より古ければ頼む。戻す直前の控えは数えない', async () => {
    await writeFile(join(dir, backupFileName(jst(2026, 11, 6, 3, 30))), 'old');
    await writeFile(join(dir, backupFileName(jst(2026, 11, 8, 3, 0), 'before_restore')), 'safety');
    expect(await scheduleCatchUp(deps())).toBe(true);
    await (await world.queues.backup.getJob('backup-catch-up'))?.remove();
  });

  it('無効なら頼まない', async () => {
    await writeSetting(world.db, 'backup.enabled', false);
    expect(await scheduleCatchUp(deps())).toBe(false);
  });
});

describe('coordinatorへの組み込み', () => {
  const start = (backup: boolean) =>
    createCoordinator({
      databaseUrl: world.databaseUrl,
      redisUrl: world.redisUrl,
      mirakcABaseUrl: 'http://127.0.0.1:9',
      workerName: 'test-backup',
      log: pino({ level: 'silent' }),
      timings: {
        backupTime: '03:30',
        lockTtlMs: 3_000,
        sseBackoffMinMs: 50,
        sseBackoffMaxMs: 100,
      },
      ...(backup ? { backup: { dir, tools } } : {}),
    });

  it('毎日の予定（日本時間03:30）と、バックアップがないときの追いつきを登録する', async () => {
    const coordinator = start(true);
    try {
      await coordinator.whenActive();
      const schedulers = await world.queues.backup.getJobSchedulers();
      const daily = schedulers.find((s) => s.key === 'backup-daily');
      expect(daily?.pattern).toBe('30 3 * * *');
      expect(daily?.tz).toBe('Asia/Tokyo');
      expect(await world.queues.backup.getJob('backup-catch-up')).toBeDefined();
    } finally {
      await coordinator.stop();
    }
  }, 60_000);

  it('設定で無効なら、予定も追いつきも登録しない', async () => {
    await writeSetting(world.db, 'backup.enabled', false);
    const coordinator = start(true);
    try {
      await coordinator.whenActive();
      expect(await world.queues.backup.getJobSchedulers()).toEqual([]);
      expect(await world.queues.backup.getJob('backup-catch-up')).toBeUndefined();
    } finally {
      await coordinator.stop();
    }
  }, 60_000);

  it('バックアップの設定を渡さなければ、予定を登録しない', async () => {
    const coordinator = start(false);
    try {
      await coordinator.whenActive();
      expect(await world.queues.backup.getJobSchedulers()).toEqual([]);
    } finally {
      await coordinator.stop();
    }
  }, 60_000);
});
