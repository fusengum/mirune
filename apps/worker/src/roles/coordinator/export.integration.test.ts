import { access, chmod, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  exportFiles,
  exportTargets,
  insertKeep,
  jobs,
  keeps,
  notifications,
  programMedia,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { jobIds } from '@mirune/shared/queue';
import { type ExportTargets, createExportTargets } from '../../adapters/export-target';
import { runExport } from '../../jobs/export';
import { DAY, type World, startWorld } from '../../testing/world';
import type { Deps } from './deps';
import { registerExport, syncExports } from './export';

/*
 * 録画の書き出し：coordinatorが書き出すべき実体をexportキューに積み、encoderのジョブが
 * 本物の子プロセスで一時ディレクトリの書き出し先へコピーして、coordinatorが登録する。
 * BullMQのWorkerは動かさず、積んだジョブを順に処理する。
 */

const INSTALL_ID = 'test-install';
let world: World;
let exportDir: string;
let adapter: ExportTargets;
let userId: number;

beforeAll(async () => {
  world = await startWorld();
  exportDir = join(world.base, 'export');
  adapter = createExportTargets({ exportDir });
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.db.delete(exportTargets);
  await world.reset();
  await rm(exportDir, { recursive: true, force: true });
  await mkdir(join(exportDir, 'nas1'), { recursive: true });
  const [user] = await world.db
    .insert(users)
    .values({ login: 'keeper@example.com', displayName: '残す人' })
    .returning();
  if (user === undefined) throw new Error('準備に失敗した');
  userId = user.id;
});

const deps = (now = new Date()): Deps =>
  world.deps({ exportTargets: adapter, installId: INSTALL_ID, now: () => now });
/** 「残す」の5分の待ちが過ぎた時刻 */
const later = (minutes = 6) => new Date(Date.now() + minutes * 60_000);

async function addTarget(over: Partial<typeof exportTargets.$inferInsert> = {}) {
  const [target] = await world.db
    .insert(exportTargets)
    .values({ name: 'NAS', dir: 'nas1', ...over })
    .returning();
  if (target === undefined) throw new Error('書き出し先を作れなかった');
  await adapter.mark(target.dir, { installId: INSTALL_ID, target: target.uuid });
  return target;
}

async function addProgram(options: { keep?: boolean; expiresIn?: number; name?: string } = {}) {
  const added = await world.addConverted({
    name: options.name ?? '番組',
    sizeBytes: 2,
    ...(options.expiresIn === undefined
      ? {}
      : { expiresAt: new Date(Date.now() + options.expiresIn) }),
  });
  if (options.keep === true) {
    await insertKeep(world.db, { programId: added.programId, userId });
  }
  return added;
}

const files = () => world.db.select().from(exportFiles).orderBy(exportFiles.id);
const waiting = async () => {
  const jobs = await world.queues.export.getJobs(['waiting', 'prioritized']);
  return jobs.sort((a, b) => (a.opts.priority ?? 0) - (b.opts.priority ?? 0));
};

/** 積まれたジョブを順に処理して、登録する */
async function work(): Promise<number> {
  const jobs = await waiting();
  for (const job of jobs) {
    const result = await runExport(
      {
        registry: world.queues.registry,
        targets: adapter,
        archiveRoot: world.archiveRoot,
        installId: INSTALL_ID,
        log: pino({ level: 'silent' }),
      },
      job.data,
    );
    await registerExport(deps(), {
      kind: 'register-export',
      targetId: job.data.targetId,
      mediaId: job.data.mediaId,
      result,
    });
    await job.remove();
  }
  return jobs.length;
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

describe('録画の書き出し', () => {
  it('残した番組は、残して5分後に積んでコピーする。doneは2回書かない', async () => {
    await addTarget();
    await addProgram({ keep: true });
    await addProgram();

    expect(await syncExports(deps())).toMatchObject({ enqueued: 0, waiting: 1 });
    expect(await files()).toEqual([]);

    expect((await syncExports(deps(later()))).enqueued).toBe(1);
    expect(await work()).toBe(1);
    const [row] = await files();
    expect(row).toMatchObject({ state: 'done', sizeBytes: 2 });
    expect(await readFile(join(exportDir, 'nas1', row?.relPath ?? ''), 'utf8')).toBe('ts');
    expect((await syncExports(deps(later()))).enqueued).toBe(0);
  });

  it('allは残していなくても積み、期限の早い順になる', async () => {
    await addTarget({ scope: 'all' });
    const late = await addProgram({ expiresIn: 20 * DAY });
    const soon = await addProgram({ expiresIn: 2 * DAY });
    const kept = await addProgram({ keep: true, expiresIn: DAY });

    expect((await syncExports(deps())).enqueued).toBe(3);
    expect((await waiting()).map((job) => job.data.mediaId)).toEqual([
      soon.mediaId,
      late.mediaId,
      kept.mediaId,
    ]);
  });

  it('start_fromより前の番組は積まない', async () => {
    await addTarget({ scope: 'all', startFrom: new Date() });
    await addProgram();
    await syncExports(deps(later()));
    expect(await files()).toEqual([]);
  });

  it('書き出す前に元が消えるとmissedになり、積み直さない。30日で削除する', async () => {
    await addTarget({ scope: 'all' });
    const added = await addProgram();
    await syncExports(deps());
    await world.db
      .update(programMedia)
      .set({ deletedAt: new Date(), status: 'expired' })
      .where(eq(programMedia.id, added.mediaId));

    expect((await syncExports(deps())).missed).toBe(1);
    expect(await waiting()).toEqual([]);
    await syncExports(deps());
    expect((await files()).map((row) => row.state)).toEqual(['missed']);
    await syncExports(deps(new Date(Date.now() + 31 * DAY)));
    expect(await files()).toEqual([]);
  });

  it('残すのをやめると、待ちは取り下げ、実行中には止めるシグナルを出す', async () => {
    await addTarget();
    const added = await addProgram({ keep: true });
    await syncExports(deps(later()));
    await world.db.delete(keeps).where(eq(keeps.programId, added.programId));

    await syncExports(deps(later()));
    expect(await files()).toEqual([]);
    expect(await waiting()).toEqual([]);

    // 実行中の扱い：行がcopyingのまま残すのをやめる
    await insertKeep(world.db, { programId: added.programId, userId });
    await syncExports(deps(later()));
    const [job] = await waiting();
    await expect(
      runExport(
        {
          registry: world.queues.registry,
          targets: adapter,
          archiveRoot: world.archiveRoot,
          installId: INSTALL_ID,
          log: pino({ level: 'silent' }),
          isCancelled: () => Promise.resolve(true),
        },
        job?.data ?? (undefined as never),
      ),
    ).rejects.toMatchObject({ name: 'ExportCancelled' });
  });

  it('同じ名前で同じ中身は書き出し済み、違う中身は(2)', async () => {
    const target = await addTarget({ scope: 'all', layout: 'flat' });
    const added = await addProgram();
    await syncExports(deps());
    const [job] = await waiting();
    const relPath = job?.data.relPath ?? '';
    await writeFile(join(exportDir, 'nas1', relPath), 'ts');
    await work();
    const [first] = await files();
    expect(first).toMatchObject({ state: 'done', relPath, verifyMode: 'direct' });
    expect(first?.sha256).toHaveLength(64);
    expect(first?.verifiedAt).not.toBeNull();

    // 大きさは同じで中身が違う
    await writeFile(join(exportDir, 'nas1', relPath), 'xx');
    await world.db
      .update(exportFiles)
      .set({ state: 'pending' })
      .where(and(eq(exportFiles.targetId, target.id), eq(exportFiles.mediaId, added.mediaId)));
    await world.queues.export.remove(jobIds.export(target.id, added.mediaId));
    await syncExports(deps());
    await work();
    expect((await files())[0]?.relPath).toBe(relPath.replace(/\.ts$/, ' (2).ts'));
  });

  it('目印がなければ書かず、missingにして積まない', async () => {
    await addTarget({ scope: 'all' });
    await addProgram();
    await rm(join(exportDir, 'nas1', '.mirune-export'));

    expect((await syncExports(deps())).enqueued).toBe(0);
    const [target] = await world.db.select().from(exportTargets);
    expect(target?.state).toBe('missing');
    expect((await files()).map((row) => row.state)).toEqual(['pending']);
    expect(await exists(join(exportDir, 'nas1', '.mirune-export'))).toBe(false);
  });

  it('1日たった失敗は積み直す', async () => {
    await addTarget({ scope: 'all' });
    await addProgram();
    await syncExports(deps());
    await (await waiting())[0]?.remove();
    await world.db.update(exportFiles).set({ state: 'failed' });

    expect((await syncExports(deps())).enqueued).toBe(0);
    expect((await syncExports(deps(new Date(Date.now() + 2 * DAY)))).enqueued).toBe(1);
  });

  it('読み直しが合わなければ、作業用のファイルを残さず、doneにしない', async () => {
    await addTarget({ scope: 'all', layout: 'flat' });
    await addProgram();
    await syncExports(deps());
    const bin = join(world.base, 'fake-dd');
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, 'dd'),
      '#!/bin/sh\ncase "$*" in *of=/dev/null*) exit 0;; esac\necho broken\n',
    );
    await chmod(join(bin, 'dd'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);

    await expect(work()).rejects.toMatchObject({ code: 'verify' });
    vi.unstubAllEnvs();
    expect((await files())[0]?.state).toBe('pending');
    expect(await readdir(join(exportDir, 'nas1'))).toEqual(['.mirune-export']);
  });

  /** 書き出したあとの状態を作り、書き出したファイルのパスを返す */
  async function exported(count: number): Promise<string[]> {
    await addTarget({ scope: 'all', layout: 'flat' });
    for (let n = 0; n < count; n += 1) await addProgram({ name: `番組${n}` });
    await syncExports(deps());
    await work();
    return (await files()).map((row) => join(exportDir, 'nas1', row.relPath ?? ''));
  }
  const tomorrow = () => new Date(Date.now() + 2 * DAY);

  it('定期の確認で、ないファイルは待ちに戻し、元もなければlostにする', async () => {
    const paths = await exported(3);
    await rm(paths[0] ?? '');
    await writeFile(paths[1] ?? '', 'x');
    const second = (await files())[1];
    await world.db
      .update(programMedia)
      .set({ deletedAt: new Date(), status: 'expired' })
      .where(eq(programMedia.id, second?.mediaId ?? 0));

    await syncExports(deps());
    const rows = await files();
    expect(rows.map((row) => row.state)).toEqual(['pending', 'lost', 'done']);
    expect(rows[0]).toMatchObject({ relPath: null, sha256: null });
    expect(rows[0]?.recopiedAt).not.toBeNull();
    expect(rows[2]?.checkedAt).not.toBeNull();

    expect((await syncExports(deps())).enqueued).toBe(1);
    await work();
    expect((await files()).map((row) => row.state)).toEqual(['done', 'lost', 'done']);
    expect(await exists(paths[0] ?? '')).toBe(true);
  });

  it('前の確認から間隔が過ぎるまでは確かめない。目印がなければ確かめない', async () => {
    const [path] = await exported(1);
    await syncExports(deps());
    await rm(path ?? '');
    await syncExports(deps());
    expect((await files())[0]?.state).toBe('done');

    const marker = join(exportDir, 'nas1', '.mirune-export');
    const saved = await readFile(marker);
    await rm(marker);
    await syncExports(deps(tomorrow()));
    expect((await files())[0]?.state).toBe('done');

    await writeFile(marker, saved);
    await syncExports(deps(tomorrow()));
    expect((await files())[0]?.state).toBe('pending');
  });

  it('取り違えの疑いがあれば、行を変えない', async () => {
    const paths = await exported(10);
    for (const path of paths) await rm(path);
    await syncExports(deps());
    expect((await files()).every((row) => row.state === 'done')).toBe(true);
    const [target] = await world.db.select().from(exportTargets);
    expect(target?.suspectCount).toBe(10);
  });

  it('待ちの時間の設定が0なら、すぐ積む', async () => {
    await writeSetting(world.db, 'keep_copy.start_delay_minutes', 0);
    await addTarget();
    await addProgram({ keep: true });
    expect((await syncExports(deps(later(0)))).enqueued).toBe(1);
  });

  describe('見張りと通知', () => {
    const HOUR = 3_600_000;
    const at = (hours: number) => new Date(Date.now() + hours * HOUR);
    const sent = async (kind: string) =>
      world.db.select().from(notifications).where(eq(notifications.kind, kind));
    const target = async () => (await world.db.select().from(exportTargets))[0];
    const marker = () => join(exportDir, 'nas1', '.mirune-export');

    it('見つからない状態が24時間続いたら1回通知し、戻ったら戻ったことを通知して続ける', async () => {
      await addTarget({ scope: 'all' });
      await addProgram();
      const saved = await readFile(marker());
      await rm(marker());

      await syncExports(deps(at(0)));
      expect((await target())?.state).toBe('missing');
      await syncExports(deps(at(23)));
      expect(await sent('export_target_missing')).toHaveLength(0);
      await syncExports(deps(at(25)));
      await syncExports(deps(at(30)));
      const [missing, ...rest] = await sent('export_target_missing');
      expect(rest).toEqual([]);
      expect(missing?.message).toContain('バックアップ先「NAS」が24時間以上見つかりません');
      expect(missing?.message).toContain('（待ち1本）');
      expect(await waiting()).toEqual([]);

      await writeFile(marker(), saved);
      expect((await syncExports(deps(at(31)))).enqueued).toBe(1);
      expect((await target())?.state).toBe('ok');
      expect(await sent('export_target_recovered')).toHaveLength(1);
      expect((await target())?.missingNotifiedAt).toBeNull();
      await syncExports(deps(at(32)));
      expect(await sent('export_target_recovered')).toHaveLength(1);
    });

    it('通知する前に戻ったなら、どちらも通知しない', async () => {
      await addTarget({ scope: 'all' });
      await addProgram();
      const saved = await readFile(marker());
      await rm(marker());
      await syncExports(deps(at(0)));
      await writeFile(marker(), saved);
      await syncExports(deps(at(1)));
      expect(await sent('export_target_missing')).toHaveLength(0);
      expect(await sent('export_target_recovered')).toHaveLength(0);
    });

    it('積んだあとで見つからなくなったら、まだ動いていないジョブを外し、戻れば積み直す', async () => {
      await addTarget({ scope: 'all' });
      await addProgram();
      expect((await syncExports(deps())).enqueued).toBe(1);
      const saved = await readFile(marker());
      await rm(marker());
      await syncExports(deps());
      expect(await waiting()).toEqual([]);
      expect((await files()).map((row) => row.state)).toEqual(['pending']);
      await writeFile(marker(), saved);
      expect((await syncExports(deps())).enqueued).toBe(1);
      expect(await work()).toBe(1);
      expect((await files()).map((row) => row.state)).toEqual(['done']);
    });

    it('空きが足りなければfullにして積まず、1回通知する。空けば自動で続ける', async () => {
      let free = 0;
      const tight: ExportTargets = {
        ...adapter,
        check: async (dir) => {
          const status = await adapter.check(dir);
          return status.exists ? { ...status, free } : status;
        },
      };
      const tightDeps = (now: Date): Deps =>
        world.deps({ exportTargets: tight, installId: INSTALL_ID, now: () => now });
      await addTarget({ scope: 'all' });
      await addProgram();

      expect((await syncExports(tightDeps(at(0)))).enqueued).toBe(0);
      expect((await target())?.state).toBe('full');
      await syncExports(tightDeps(at(1)));
      const [full, ...rest] = await sent('export_target_full');
      expect(rest).toEqual([]);
      expect(full?.message).toContain('Miruneはバックアップ先のファイルを削除しません。');

      free = 10e9;
      expect((await syncExports(tightDeps(at(2)))).enqueued).toBe(1);
      expect((await target())?.state).toBe('ok');
      // 24時間のうちに不足になり直しても、通知しない
      free = 0;
      await syncExports(tightDeps(at(3)));
      expect((await target())?.state).toBe('full');
      expect(await waiting()).toEqual([]);
      expect(await sent('export_target_full')).toHaveLength(1);
      await syncExports(tightDeps(at(26)));
      expect(await sent('export_target_full')).toHaveLength(2);
    });

    it('失敗は書き出し先ごとに束ねて1日1回通知し、1日たてば積み直す', async () => {
      await addTarget({ scope: 'all' });
      await addProgram({ name: '古い番組' });
      await addProgram({ name: '新しい番組' });
      await syncExports(deps());
      for (const job of await waiting()) await job.remove();
      await world.db.update(exportFiles).set({ state: 'failed' });

      await syncExports(deps(at(1)));
      await syncExports(deps(at(2)));
      const [failed, ...rest] = await sent('export_failed');
      expect(rest).toEqual([]);
      expect(failed?.message).toContain('2本失敗しました');
      expect(failed?.message).toMatch(/いちばん新しい番組は「(古い|新しい)番組」/);

      expect((await syncExports(deps(at(49)))).enqueued).toBe(2);
      expect(await sent('export_failed')).toHaveLength(1);
    });

    it('定期の確認でファイルが見つからなければ、本数を通知する', async () => {
      const paths = await exported(2);
      await rm(paths[0] ?? '');
      await syncExports(deps());
      const [lost] = await sent('export_files_lost');
      expect(lost?.message).toContain(
        'ファイルが1本見つかりませんでした。1本は、Miruneからコピーし直します。',
      );
    });

    it('取り違えの疑いでは、コピーし直さないことを通知する', async () => {
      const paths = await exported(10);
      for (const path of paths) await rm(path);
      await syncExports(deps());
      const [lost] = await sent('export_files_lost');
      expect(lost?.message).toContain('コピーし直していません');
    });
  });

  it('workerが落ちて止まったジョブが待ちに戻ったのに、行がコピー中のままなら待ちに戻す', async () => {
    await addTarget({ scope: 'all' });
    await addProgram();
    await addProgram();
    expect((await syncExports(deps())).enqueued).toBe(2);
    // 動き出したことは反映したが、止まって待ちに戻ったこと（イベント）を受け取れなかった
    await world.db.update(exportFiles).set({ state: 'copying' });
    await world.db.update(jobs).set({ state: 'active' }).where(eq(jobs.kind, 'export'));

    await syncExports(deps());
    expect((await files()).map((row) => row.state)).toEqual(['pending', 'pending']);
    const history = await world.db.select().from(jobs).where(eq(jobs.kind, 'export'));
    expect(history.map((row) => row.state)).toEqual(['queued', 'queued']);
    expect(await waiting()).toHaveLength(2);
  });
});
