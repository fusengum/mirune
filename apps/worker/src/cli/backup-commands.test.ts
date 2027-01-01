import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@mirune/shared/db';
import { type BackupContext, backupNow, backupRestore } from './backup-commands';

/*
 * 管理コマンドのバックアップ：置き場所の目印がなければ（ディスクが外れている）、書き込み（now）と戻す（restore）を断る。
 * 断るときは、DBにも置き場にもpg_dumpにも触れない
 */

function context(check: () => Promise<boolean>): BackupContext & { lines: string[] } {
  const lines: string[] = [];
  return {
    // 触れたら落ちる（断る前にDBを使わない）
    db: new Proxy({}, { get: () => () => Promise.reject(new Error('DBに触れた')) }) as Database,
    dir: '/srv/mirune/backup',
    databaseUrl: 'postgres://example.invalid/mirune',
    tools: { pgDump: vi.fn(), pgRestore: vi.fn() } as unknown as BackupContext['tools'],
    print: (line) => lines.push(line),
    confirm: () => Promise.resolve(true),
    storageGuard: { check },
    lines,
  };
}

describe('バックアップの置き場の目印', () => {
  it('backup nowは、目印がなければ断り、何も取らない', async () => {
    const check = vi.fn(() => Promise.resolve(false));
    const ctx = context(check);
    await expect(backupNow(ctx)).rejects.toThrow(/バックアップの置き場.*目印がない.*外れている/);
    expect(check).toHaveBeenCalledWith('backup');
    expect(ctx.lines).toEqual([]);
    expect(ctx.tools.pgDump).not.toHaveBeenCalled();
  });

  it('backup restoreも、目印がなければ断る', async () => {
    const ctx = context(() => Promise.resolve(false));
    await expect(
      backupRestore(ctx, { name: 'mirune-20261108-033000.dump', yes: true, force: true }),
    ).rejects.toThrow(/目印がない/);
    expect(ctx.tools.pgRestore).not.toHaveBeenCalled();
  });
});
