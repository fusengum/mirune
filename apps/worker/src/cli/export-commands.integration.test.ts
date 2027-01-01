import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { exportFiles, exportTargets, insertKeep, users } from '@mirune/shared/db';
import { type ExportTargets, createExportTargets } from '../adapters/export-target';
import { type World, startWorld } from '../testing/world';
import { parseAdminArgs } from './args';
import { type ExportContext, runExportCommand } from './export-commands';

/*
 * 管理コマンドの`export`：設定の画面と同じ処理（@mirune/shared/dbの書き出し先の読み書きと、
 * coordinatorの追加の処理）を通して、追加・一覧・変更・状況・やり直し・削除を本物のPostgresで通す。
 */

const INSTALL_ID = 'test-install';
let world: World;
let exportDir: string;
let adapter: ExportTargets;
let output: string[];
let answers: boolean[];
let questions: string[];
let signals: number;
let removed: string[];

beforeAll(async () => {
  world = await startWorld();
  exportDir = join(world.base, 'export-cli');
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
  output = [];
  answers = [];
  questions = [];
  signals = 0;
  removed = [];
});

const context = (): ExportContext => ({
  targets: adapter,
  installId: INSTALL_ID,
  confirm: (question) => {
    questions.push(question);
    return Promise.resolve(answers.shift() ?? false);
  },
  signalReconcile: () => {
    signals += 1;
    return Promise.resolve();
  },
  removeJob: (targetId, mediaId) => {
    removed.push(`${targetId}-${mediaId}`);
    return Promise.resolve();
  },
});

async function cli(line: string) {
  const command = parseAdminArgs(line.split(' '));
  if (!command.kind.startsWith('export.')) throw new Error('exportのコマンドではない');
  await runExportCommand(command as Parameters<typeof runExportCommand>[0], {
    db: world.db,
    print: (text) => output.push(text),
    export: context(),
  });
}

describe('管理コマンドのexport', () => {
  it('追加では、マウントがないこと・すでにある番組の本数を確認し、行と目印を作って合図を送る', async () => {
    const [user] = await world.db
      .insert(users)
      .values({ login: 'keeper@example.com', displayName: '残す人' })
      .returning();
    const kept = await world.addConverted({ name: '残した番組', sizeBytes: 1_000_000_000 });
    await insertKeep(world.db, { programId: kept.programId, userId: user?.id ?? 0 });
    await world.addConverted({ name: '残していない番組' });

    // 一時ディレクトリは同じファイルシステムなので、マウントがないと尋ねる。断れば追加しない
    await expect(cli('export target add --name NAS --dir nas1')).rejects.toThrow();
    expect(await world.db.select().from(exportTargets)).toEqual([]);

    answers = [true, true];
    questions = [];
    output = [];
    await cli('export target add --name NAS --dir nas1');
    expect(questions).toHaveLength(2);
    expect(output[0]).toContain('マウントされていない');
    expect(output[1]).toContain('残した番組1本');
    const [target] = await world.db.select().from(exportTargets);
    expect(target).toMatchObject({ name: 'NAS', dir: 'nas1', startFrom: null });
    expect(await adapter.check('nas1')).toMatchObject({
      marker: { installId: INSTALL_ID, target: target?.uuid },
    });
    expect(signals).toBe(1);

    await expect(cli('export target add --name 2つめ --dir nas1 --yes')).rejects.toThrow(
      '登録済み',
    );
    await expect(cli('export target add --name NAS --dir nas9 --yes')).rejects.toThrow(
      '指定できるフォルダー：nas1',
    );
  });

  it('一覧・変更・状況・やり直し・削除', async () => {
    await cli('export target add --name NAS --dir nas1 --yes --no-existing');
    const [target] = await world.db.select().from(exportTargets);
    if (target === undefined) throw new Error('追加できなかった');
    expect(target.startFrom).toBeInstanceOf(Date);

    output = [];
    await cli('export target list');
    expect(output.join('\n')).toContain('NAS');

    await cli(`export target set ${target.id} --enabled off --layout flat`);
    const [changed] = await world.db.select().from(exportTargets);
    expect(changed).toMatchObject({ enabled: false, layout: 'flat', name: 'NAS' });

    const media = await world.addConverted({ name: '失敗した番組' });
    await world.db.insert(exportFiles).values({
      targetId: target.id,
      programId: media.programId,
      mediaId: media.mediaId,
      state: 'failed',
      attempts: 3,
      error: 'io',
    });
    output = [];
    await cli('export status');
    expect(output.join('\n')).toContain('失敗1本');

    await cli(`export redo --target ${target.id}`);
    const [row] = await world.db.select().from(exportFiles);
    expect(row).toMatchObject({ state: 'pending', attempts: 0, error: null });
    expect(removed).toEqual([`${target.id}-${media.mediaId}`]);

    await cli(`export target remove ${target.id} --yes`);
    expect(await world.db.select().from(exportTargets)).toEqual([]);
  });
});
