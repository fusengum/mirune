import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { notifications } from '@mirune/shared/db';
import { redisKeys } from '@mirune/shared/queue';
import { createStorageMarkerGuard } from '../../adapters/storage-marker';
import { type World, startWorld } from '../../testing/world';
import { runHealth } from './health';
import { recordStorageBaseline } from './storage-mounts';

/*
 * 録画先・保存先のつながりの見張り（storage-mounts.ts）の結合テスト：本物のPostgres・Redis。
 * ファイルシステムの印（dev）は差し替えて、「マウントが外れた」を作る。時計も差し替える。
 */

const MIN = 60_000;
const SYSTEM_DEV = 1;
const HDD_DEV = 2;

let world: World;
let stateDir: string;
let clock: number;
/** 置き場（ringRootとarchiveRootの下）のdev。システム側（状態ディレクトリと /etc/hosts）はSYSTEM_DEV */
let storageDev: number;
/** システム側の印を取れない状態にする */
let systemUnreadable: boolean;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-storage-state-'));
  clock = Date.parse('2026-11-09T12:00:00+09:00');
  storageDev = HDD_DEV;
  systemUnreadable = false;
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

const fsDev = (path: string): Promise<number | null> => {
  if (path === stateDir || path === '/etc/hosts') {
    return Promise.resolve(systemUnreadable ? null : SYSTEM_DEV);
  }
  if (path.startsWith(world.ringRoot) || path.startsWith(world.archiveRoot)) {
    return Promise.resolve(storageDev);
  }
  return Promise.resolve(null);
};

const deps = () => world.deps({ now: () => new Date(clock), mirakcStateDir: stateDir, fsDev });
const advance = (minutes: number) => {
  clock += minutes * MIN;
};
const check = () => runHealth(deps());
/** 置き場の通知のみ（このテストはmirakc Aにつながらないので、録画の停止の通知も混ざる） */
const rows = async () =>
  (await world.db.select().from(notifications).orderBy(notifications.id)).filter((r) =>
    r.kind.startsWith('storage_'),
  );
const kinds = async () => (await rows()).map((r) => r.kind);
const kindsOf = kinds;

describe('録画先・保存先がつながっているかの確認', () => {
  it('別のディスクとしてつながっていた置き場が、システムと同じになって3分続いたら通知し、戻ったら1回だけ知らせる', async () => {
    // つながっている間に印が付く（初期設定を済ませた構成）
    expect((await check()).storageMounts.watched).toBeGreaterThan(0);
    expect(await kinds()).toEqual([]);

    // マウントが外れ、コンテナからは空のディレクトリ（システムのディスク）が見える
    storageDev = SYSTEM_DEV;
    advance(1);
    let summary = await check();
    expect(summary.storageMounts.missing).toBeGreaterThan(0);
    expect(summary.storageMounts.missingNotified).toBe(false);
    advance(1);
    await check();
    expect(await kinds()).toEqual([]);

    // 最初に見つけてから3分（しきい値）で通知する
    advance(2);
    summary = await check();
    expect(summary.storageMounts.missingNotified).toBe(true);
    const [note] = await rows();
    expect(note).toMatchObject({ kind: 'storage_missing', severity: 'error' });
    expect(note?.message).toBe(
      '全録の録画先、変換済みの番組の保存先が見つかりません。録画や変換済みの番組を保存できないおそれがあります。ディスクが接続されているか確認してください。',
    );
    // 続く間は、クールダウンの間に重ねて出さない
    advance(1);
    await check();
    expect(await kinds()).toEqual(['storage_missing']);

    // つながりが戻った
    storageDev = HDD_DEV;
    advance(1);
    summary = await check();
    expect(summary.storageMounts.recoveredNotified).toBe(true);
    expect(await kinds()).toEqual(['storage_missing', 'storage_recovered']);
    // 戻ったあとは何も出さない
    advance(1);
    await check();
    expect(await kinds()).toEqual(['storage_missing', 'storage_recovered']);
  });

  it('3分に届く前に戻ったときは、通知しない（起動の直後に、マウントが数秒遅れるだけの場合）', async () => {
    await check();
    storageDev = SYSTEM_DEV;
    advance(1);
    await check();
    advance(1);
    await check();
    storageDev = HDD_DEV;
    advance(1);
    const summary = await check();
    expect(summary.storageMounts.missing).toBe(0);
    expect(await kinds()).toEqual([]);
    // つながらない記録は消えている：あとで外れたら、そこから数え直す
    expect(
      (await world.redis.hkeys(redisKeys.healthStorages)).filter((f) => f.startsWith('missing:')),
    ).toEqual([]);
  });

  it('もともとマウントを使わない構成（置き場がずっとシステムと同じ）は、見張らず、通知もしない', async () => {
    storageDev = SYSTEM_DEV;
    for (let i = 0; i < 10; i += 1) {
      const summary = await check();
      expect(summary.storageMounts.watched).toBe(0);
      advance(1);
    }
    expect(await kinds()).toEqual([]);
  });

  it('置き場がなくなった（パスがない）ときも、つながっていた印があれば通知する', async () => {
    await check();
    const missingDev = (path: string) =>
      path.startsWith(world.ringRoot) ? Promise.resolve(null) : fsDev(path);
    const absent = () =>
      world.deps({ now: () => new Date(clock), mirakcStateDir: stateDir, fsDev: missingDev });
    advance(1);
    await runHealth(absent());
    advance(3);
    const summary = await runHealth(absent());
    expect(summary.storageMounts.missingNotified).toBe(true);
    const [note] = await rows();
    expect(note?.message).toContain('全録の録画先');
  });

  it('システム側の印を取れないときは、判定せず、何も通知しない', async () => {
    await check();
    systemUnreadable = true;
    storageDev = SYSTEM_DEV;
    for (let i = 0; i < 6; i += 1) {
      advance(1);
      await check();
    }
    expect(await kinds()).toEqual([]);
  });

  it('通知の文は、ですます調で、内部用語を出さない', async () => {
    await check();
    storageDev = SYSTEM_DEV;
    advance(1);
    await check();
    advance(3);
    await check();
    storageDev = HDD_DEV;
    advance(1);
    await check();
    for (const row of await rows()) {
      expect(row.message.endsWith('。')).toBe(true);
      expect(row.message).not.toMatch(/ring|mount|マウント|ファイルシステム|dev\b|パス/i);
    }
  });
});

describe('初期設定の保存先の確認での基準', () => {
  it('別のディスクなら印を付け、システムと同じなら印と「つながっていない」の記録を消す', async () => {
    const path = join(world.ringRoot, 'ring-a');
    await recordStorageBaseline(deps(), [path, world.ringRoot]);
    const fields = async () => (await world.redis.hkeys(redisKeys.healthStorages)).sort();
    expect(await fields()).toEqual([`mounted:${world.ringRoot}`, `mounted:${path}`].sort());

    // 外れたままhealthが数え始めた状態
    await world.redis.hset(redisKeys.healthStorages, `missing:${path}`, String(clock));
    // マウントを使わない構成に変えて、確認し直した
    storageDev = SYSTEM_DEV;
    await recordStorageBaseline(deps(), [path, world.ringRoot]);
    expect(await fields()).toEqual([]);
  });

  it('システム側の印を取れないときは、何も記録しない', async () => {
    systemUnreadable = true;
    await recordStorageBaseline(deps(), [world.ringRoot]);
    expect(await world.redis.hkeys(redisKeys.healthStorages)).toEqual([]);
  });
});

describe('置き場所の目印の見張り', () => {
  const guard = (kinds: ('ring' | 'archive' | 'backup')[]) =>
    createStorageMarkerGuard({
      kinds,
      roots: { ring: world.ringRoot, archive: world.archiveRoot, backup: stateDir },
      cacheMs: 0,
    });
  const markerDeps = (kinds: ('ring' | 'archive' | 'backup')[]) =>
    world.deps({
      now: () => new Date(clock),
      mirakcStateDir: stateDir,
      fsDev,
      storageGuard: guard(kinds),
    });
  const run = (kinds: ('ring' | 'archive' | 'backup')[]) => runHealth(markerDeps(kinds));
  const putMarker = (root: string) =>
    writeFile(join(root, '.mirune-storage'), 'mirune_storage=1\n');
  const state = () => world.redis.hgetall(redisKeys.storageMarkerMissing);

  it('目印がなければ、しきい値の前から画面用の状態を書き、3分続いたら1回通知する。戻ったら1回だけ知らせて状態を消す', async () => {
    // マウントを使わない構成（devは同じ）でも、目印で見つけられる
    storageDev = SYSTEM_DEV;
    const kinds = ['ring', 'archive'] as ('ring' | 'archive')[];
    let summary = await run(kinds);
    expect(summary.storageMounts.missing).toBe(2);
    expect(Object.keys(await state()).sort()).toEqual(['archive', 'ring']);
    expect(await kindsOf()).toEqual([]);

    advance(3);
    summary = await run(kinds);
    expect(summary.storageMounts.missingNotified).toBe(true);
    const [note] = await rows();
    expect(note).toMatchObject({ kind: 'storage_missing', severity: 'error' });
    expect(note?.message).toBe(
      '録画用のディスクが見つかりません（全録の録画先、変換済みの番組の保存先）。全録を停止しています。変換と予約録画の保存を停止しています。ディスクの接続とマウントを確認してください。',
    );
    // 続く間は重ねて出さない
    advance(1);
    await run(kinds);
    expect(await kindsOf()).toEqual(['storage_missing']);

    // 全録の録画先だけ戻った：まだ変換済みが見つからないので、戻りの通知は出さない
    await putMarker(world.ringRoot);
    advance(1);
    await run(kinds);
    expect(Object.keys(await state())).toEqual(['archive']);
    expect(await kindsOf()).toEqual(['storage_missing']);

    await putMarker(world.archiveRoot);
    advance(1);
    summary = await run(kinds);
    expect(summary.storageMounts.recoveredNotified).toBe(true);
    const all = await rows();
    expect(all.map((r) => r.message).at(-1)).toBe(
      '録画用のディスクが戻りました（全録の録画先、変換済みの番組の保存先）。',
    );
    expect(await state()).toEqual({});
    advance(1);
    await run(kinds);
    expect(await kindsOf()).toEqual(['storage_missing', 'storage_recovered']);
  });

  it('3分に届く前に戻ったときは、通知しない', async () => {
    storageDev = SYSTEM_DEV;
    await run(['backup']);
    expect(Object.keys(await state())).toEqual(['backup']);
    advance(1);
    await putMarker(stateDir);
    await run(['backup']);
    expect(await state()).toEqual({});
    advance(5);
    await run(['backup']);
    expect(await kindsOf()).toEqual([]);
  });

  it('MIRUNE_STORAGE_MARKERSが空なら、どこも見張らず、画面用の状態も書かない', async () => {
    storageDev = SYSTEM_DEV;
    for (let i = 0; i < 5; i += 1) {
      await run([]);
      advance(1);
    }
    expect(await state()).toEqual({});
    expect(await kindsOf()).toEqual([]);
  });

  it('別のファイルシステムの見張りと目印の見張りが同じ置き場所を見つけても、通知は1つ', async () => {
    await run(['ring']); // 目印はない。dev比較では「つながっていた」印を付ける
    await putMarker(world.ringRoot);
    await run(['ring']);
    storageDev = SYSTEM_DEV; // マウントが外れ、目印も見えない
    await rm(join(world.ringRoot, '.mirune-storage'));
    advance(1);
    await run(['ring']);
    advance(3);
    await run(['ring']);
    advance(1);
    await run(['ring']);
    expect(await kindsOf()).toEqual(['storage_missing']);
    const [note] = await rows();
    expect(note?.message).toContain('録画用のディスクが見つかりません（全録の録画先');
  });

  it('通知の文は、ですます調で、内部用語を出さない', async () => {
    storageDev = SYSTEM_DEV;
    const kinds = ['ring', 'archive', 'backup'] as ('ring' | 'archive' | 'backup')[];
    await run(kinds);
    advance(3);
    await run(kinds);
    for (const root of [world.ringRoot, world.archiveRoot, stateDir]) await putMarker(root);
    advance(1);
    await run(kinds);
    const all = await rows();
    expect(all).toHaveLength(2);
    for (const row of all) {
      expect(row.message.endsWith('。')).toBe(true);
      expect(row.message).not.toMatch(/ring|archive|backup|worker|mirakc|ジョブ|マウント先|パス/i);
    }
  });
});
