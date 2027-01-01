import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  createDb,
  readSetting,
  runMigrations,
  seed,
  writeSetting,
} from '@mirune/shared/db';
import { backupFileName } from '@mirune/shared/domain';
import { backupList, backupNow, backupRestore } from '../cli/backup-commands';
import {
  BackupError,
  createBackup,
  listBackups,
  pgConnectionEnv,
  restoreBackup,
  rotateBackups,
} from './pg-backup';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';

/*
 * バックアップの作成・世代の整理・戻しを、本物のPostgres（testcontainers）と本物のpg_dump・pg_restoreで確かめる。
 * postgresql-clientがない環境でも動くよう、testing/pg-docker.mjs がpostgres:16のイメージの中のコマンドに差し替える。
 * 取る → 変える → 戻すと、取った時点の内容に戻る。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);
const wrapper = fileURLToPath(new URL('../testing/pg-docker.mjs', import.meta.url));

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let databaseUrl: string;
let base: string;
let dir: string;
let tools: { pgDump: string; pgRestore: string };

const jst = (y: number, mo: number, d: number, h = 3, mi = 30, s = 0): Date =>
  new Date(Date.UTC(y, mo - 1, d, h, mi, s) - 9 * 3_600_000);

beforeAll(async () => {
  pg = await startTestPostgres();
  databaseUrl = pg.url;
  // 接続は1本だけ（戻す前の「ほかの接続がない」確認を、実際の状態で確かめるため）
  handle = createDb(databaseUrl, { max: 1 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);

  base = await mkdtemp(join(tmpdir(), 'mirune-backup-'));
  const bin = join(base, 'bin');
  await mkdir(bin);
  for (const tool of ['pg_dump', 'pg_restore']) {
    const path = join(bin, tool);
    await writeFile(path, `#!/bin/sh\nexec node ${JSON.stringify(wrapper)} ${tool} "$@"\n`);
    await chmod(path, 0o755);
  }
  tools = { pgDump: join(bin, 'pg_dump'), pgRestore: join(bin, 'pg_restore') };
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
  await rm(base, { recursive: true, force: true });
});

beforeEach(async () => {
  dir = join(base, `backup-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('pgConnectionEnv', () => {
  it('DATABASE_URLをlibpqの環境変数にする（パスワードは引数に出さない）', () => {
    expect(pgConnectionEnv('postgres://mirune:p%40ss@postgres:5432/mirune')).toEqual({
      PGHOST: 'postgres',
      PGPORT: '5432',
      PGUSER: 'mirune',
      PGPASSWORD: 'p@ss',
      PGDATABASE: 'mirune',
      PGAPPNAME: 'mirune-backup',
    });
    expect(pgConnectionEnv('postgres://u@[::1]/db?sslmode=require')).toEqual({
      PGHOST: '::1',
      PGDATABASE: 'db',
      PGAPPNAME: 'mirune-backup',
      PGUSER: 'u',
      PGSSLMODE: 'require',
    });
  });
});

describe('createBackup', () => {
  it('取れたら正式な名前（日本時間の日時）で置かれ、書きかけは残らない', async () => {
    const at = jst(2026, 11, 8, 3, 30, 5);
    const entry = await createBackup({ dir, databaseUrl, tools, now: at });
    expect(entry.name).toBe('mirune-20261108-033005.dump');
    expect(entry.sizeBytes).toBeGreaterThan(1000);
    expect(await readdir(dir)).toEqual(['mirune-20261108-033005.dump']);
    const { entries } = await listBackups(dir);
    expect(entries.map((e) => e.name)).toEqual([entry.name]);
    // 名前にもファイルの中身の参照にも、パスワードやホスト名を入れない
    expect(entry.name).not.toMatch(/pass|mirune:|localhost|postgres/i);
  });

  it('pg_dumpが失敗したらBackupError(dump) で、書きかけを残さない', async () => {
    const bad = join(base, 'pg_dump_bad');
    await writeFile(bad, '#!/bin/sh\necho "接続できない" >&2\nexit 1\n');
    await chmod(bad, 0o755);
    const error = await createBackup({
      dir,
      databaseUrl,
      tools: { ...tools, pgDump: bad },
      now: jst(2026, 11, 8),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackupError);
    expect((error as BackupError).failure).toBe('dump');
    expect(await readdir(dir)).toEqual([]);
  });

  it('できたファイルが読めなければBackupError(verify)。正式な名前にしない', async () => {
    const lie = join(base, 'pg_dump_lie');
    await writeFile(
      lie,
      `#!/bin/sh\nfor a in "$@"; do case "$a" in --file=*) echo garbage > "\${a#--file=}";; esac; done\n`,
    );
    await chmod(lie, 0o755);
    const error = await createBackup({
      dir,
      databaseUrl,
      tools: { ...tools, pgDump: lie },
      now: jst(2026, 11, 8),
    }).catch((e: unknown) => e);
    expect((error as BackupError).failure).toBe('verify');
    expect(await readdir(dir)).toEqual([]);
  });

  it('道具がない、置き場に書けない、は理由を分けて失敗にする', async () => {
    const noTool = await createBackup({
      dir,
      databaseUrl,
      tools: { pgDump: null, pgRestore: null },
      now: jst(2026, 11, 8),
    }).catch((e: unknown) => e);
    expect((noTool as BackupError).failure).toBe('tool_missing');

    // 置き場が通常ファイル
    const file = join(base, 'not-a-dir');
    await writeFile(file, 'x');
    const notDir = await createBackup({
      dir: file,
      databaseUrl,
      tools,
      now: jst(2026, 11, 8),
    }).catch((e: unknown) => e);
    expect((notDir as BackupError).failure).toBe('directory');

    // 親がない置き場は作らない（マウントされていない可能性があるため、ホストのディスクを黙って使わない）
    const noParent = await createBackup({
      dir: join(base, 'missing-parent', 'backup'),
      databaseUrl,
      tools,
      now: jst(2026, 11, 8),
    }).catch((e: unknown) => e);
    expect((noParent as BackupError).failure).toBe('directory');
  });
});

describe('世代の整理（実ファイル）', () => {
  it('日ごと7・週ごと4を残して消し、ほかのファイルとシンボリックリンクには触れない', async () => {
    const now = jst(2026, 11, 8, 3, 40);
    for (let i = 0; i < 40; i += 1) {
      await writeFile(join(dir, backupFileName(jst(2026, 11, 8 - i, 3, 30))), `dump ${i}`);
    }
    await writeFile(join(dir, 'README.txt'), 'メモ');
    // 名前は合うがシンボリックリンク：一覧に出さず、消さない（リンク先も守る）
    const outside = join(base, 'outside.txt');
    await writeFile(outside, '外のファイル');
    await symlink(outside, join(dir, backupFileName(jst(2026, 9, 1, 3, 30))));
    // 古い書きかけは片づけ、新しい書きかけは残す
    const stale = join(dir, 'mirune-20260101-000000.dump.partial');
    const fresh = join(dir, `${backupFileName(jst(2026, 11, 8, 3, 39))}.partial`);
    await writeFile(stale, 'x');
    await writeFile(fresh, 'x');
    // 更新時刻は、整理の基準の時刻（now）から数える（実際の今から数えると、実行する日時で結果が変わる）
    const old = new Date(now.getTime() - 24 * 3_600_000);
    const recent = new Date(now.getTime() - 60_000);
    const { utimes } = await import('node:fs/promises');
    await utimes(stale, old, old);
    await utimes(fresh, recent, recent);

    const result = await rotateBackups(dir, now, { daily: 7, weekly: 4 });
    expect(result.kept).toHaveLength(11);
    expect(result.removed).toHaveLength(29);
    expect(result.partialsRemoved).toEqual(['mirune-20260101-000000.dump.partial']);

    const left = (await readdir(dir)).sort();
    expect(left).toContain('README.txt');
    expect(left).toContain(backupFileName(jst(2026, 9, 1, 3, 30)));
    expect(left).toContain(`${backupFileName(jst(2026, 11, 8, 3, 39))}.partial`);
    expect(left).not.toContain('mirune-20260101-000000.dump.partial');
    expect(left.filter((n) => /^mirune-\d{8}-\d{6}\.dump$/.test(n))).toHaveLength(12); // 11 + シンボリックリンク
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(outside, 'utf8')).toBe('外のファイル');
  });
});

describe('戻し', () => {
  const setThreshold = async (value: number) => {
    await writeSetting(db, 'notify.signal_error_per_minute', value);
  };

  it('取った時点の内容に戻る。取ったあとに足したものは消え、変えたものは元に戻る', async () => {
    await setThreshold(123);
    await db.execute(
      sql`insert into users (login, display_name) values ('before@example.com', '取る前')`,
    );
    const entry = await createBackup({ dir, databaseUrl, tools, now: jst(2026, 11, 8) });

    await setThreshold(999);
    await db.execute(
      sql`insert into users (login, display_name) values ('after@example.com', '取った後')`,
    );
    expect(await readSetting(db, 'notify.signal_error_per_minute')).toBe(999);

    await restoreBackup({ dir, name: entry.name, databaseUrl, tools });

    expect(await readSetting(db, 'notify.signal_error_per_minute')).toBe(123);
    const logins = (
      await db.execute<{ login: string }>(sql`select login from users order by login`)
    ).map((r) => r.login);
    // 取ったあとに足した行は消える（利用者の行はマイグレーション0050で、ユーザーを作るまで0人）
    expect(logins).toEqual(['before@example.com']);
    // 移行の記録も戻る（DBが使える状態のまま）
    const migrations = await db.execute(
      sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
    );
    expect((migrations[0] as { n: number }).n).toBeGreaterThan(0);
    await db.execute(sql`delete from users`);
  }, 120_000);

  it('壊れたバックアップでは何も変わらない（1つのトランザクション）', async () => {
    await setThreshold(321);
    const entry = await createBackup({ dir, databaseUrl, tools, now: jst(2026, 11, 8, 4) });
    // 中身を壊す
    await writeFile(join(dir, entry.name), 'garbage');
    const error = await restoreBackup({ dir, name: entry.name, databaseUrl, tools }).catch(
      (e: unknown) => e,
    );
    expect((error as BackupError).failure).toBe('restore');
    expect(await readSetting(db, 'notify.signal_error_per_minute')).toBe(321);
  }, 120_000);

  it('名前の形が違う、ファイルがない、は断る', async () => {
    const odd = await restoreBackup({ dir, name: '../x', databaseUrl, tools }).catch(
      (e: unknown) => e,
    );
    expect((odd as BackupError).failure).toBe('not_found');
    const missing = await restoreBackup({
      dir,
      name: 'mirune-20260101-000000.dump',
      databaseUrl,
      tools,
    }).catch((e: unknown) => e);
    expect((missing as BackupError).failure).toBe('not_found');
  });
});

describe('管理コマンド', () => {
  const makeCtx = (over: { confirm?: (q: string) => Promise<boolean>; now?: Date } = {}) => {
    const lines: string[] = [];
    return {
      lines,
      ctx: {
        db,
        dir,
        databaseUrl,
        tools,
        print: (line: string) => lines.push(line),
        confirm: over.confirm ?? (() => Promise.resolve(false)),
        now: () => over.now ?? jst(2026, 11, 8, 5, 0),
      },
    };
  };

  it('backup nowは1本取って世代を整理する。backup listに出る', async () => {
    const { ctx, lines } = makeCtx();
    await writeFile(join(dir, backupFileName(jst(2026, 10, 1))), 'old');
    await backupNow(ctx);
    expect(lines.join('\n')).toContain('バックアップを取った：mirune-20261108-050000.dump');
    expect(lines.join('\n')).toContain('世代の整理');
    const second = makeCtx();
    await backupList(second.ctx);
    expect(second.lines.join('\n')).toContain('mirune-20261108-050000.dump');
    expect(second.lines.join('\n')).toContain('通常');
  }, 120_000);

  it('backup now --label before-resetはmirune-before-reset-… の名前で取り、世代は別枠（新しい方から3本）で、通常の整理に巻き込まれない', async () => {
    // 古い通常のバックアップと、初期化の直前の控えを4本
    await writeFile(join(dir, backupFileName(jst(2026, 10, 1))), 'old');
    for (const day of [1, 2, 3, 4]) {
      await writeFile(join(dir, backupFileName(jst(2026, 11, day, 10), 'before_reset')), 'r');
    }
    const { ctx, lines } = makeCtx();
    await backupNow(ctx, { label: 'before-reset' });
    expect(lines.join('\n')).toContain(
      'バックアップを取った：mirune-before-reset-20261108-050000.dump',
    );
    const { entries } = await listBackups(dir);
    expect(entries.map((e) => [e.name, e.kind])).toEqual([
      ['mirune-before-reset-20261108-050000.dump', 'before_reset'],
      ['mirune-before-reset-20261104-103000.dump', 'before_reset'],
      ['mirune-before-reset-20261103-103000.dump', 'before_reset'],
      // 通常のバックアップは、いちばん新しい1本として残る（初期化の控えの数には入らない）
      ['mirune-20261001-033000.dump', 'regular'],
    ]);
    const second = makeCtx();
    await backupList(second.ctx);
    expect(second.lines.join('\n')).toContain('初期化の直前');
  }, 120_000);

  it('backup restore：確認でyesでなければ何も変えない。--yesなら戻す直前の状態を控えて戻す', async () => {
    await writeSetting(db, 'notify.signal_error_per_minute', 50);
    const entry = await createBackup({ dir, databaseUrl, tools, now: jst(2026, 11, 8, 1) });
    await writeSetting(db, 'notify.signal_error_per_minute', 60);

    const declined = makeCtx({ confirm: () => Promise.resolve(false) });
    await backupRestore(declined.ctx, { name: entry.name, yes: false, force: false });
    expect(declined.lines.join('\n')).toContain('中止した');
    expect(await readSetting(db, 'notify.signal_error_per_minute')).toBe(60);

    const accepted = makeCtx();
    await backupRestore(accepted.ctx, { name: entry.name, yes: true, force: false });
    expect(await readSetting(db, 'notify.signal_error_per_minute')).toBe(50);
    const names = (await readdir(dir)).sort();
    expect(names).toContain('mirune-before-restore-20261108-050000.dump');
    expect(accepted.lines.join('\n')).toContain('戻す直前の状態を控えた');
    expect(accepted.lines.join('\n')).toContain('db-migrate');
  }, 120_000);

  it('ほかの接続（web・worker）がある間は戻さない。--forceなら戻す', async () => {
    await writeSetting(db, 'notify.signal_error_per_minute', 70);
    const entry = await createBackup({ dir, databaseUrl, tools, now: jst(2026, 11, 8, 1) });
    await writeSetting(db, 'notify.signal_error_per_minute', 80);

    const other = createDb(databaseUrl, { max: 1 });
    try {
      await other.db.execute(sql`select 1`);
      const { ctx } = makeCtx();
      await expect(
        backupRestore(ctx, { name: entry.name, yes: true, force: false }),
      ).rejects.toThrow(/ほかの接続/);
      expect(await readSetting(db, 'notify.signal_error_per_minute')).toBe(80);
      await backupRestore(ctx, { name: entry.name, yes: true, force: true });
      expect(await readSetting(db, 'notify.signal_error_per_minute')).toBe(70);
    } finally {
      await other.close();
    }
  }, 120_000);

  it('名前がないbackup restoreは、一覧を見るよう案内して失敗する', async () => {
    const { ctx } = makeCtx();
    await expect(
      backupRestore(ctx, { name: 'mirune-20200101-000000.dump', yes: true, force: false }),
    ).rejects.toThrow(/backup list/);
  });
});
