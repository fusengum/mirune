import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { configRevisions, notifications, workers, writeSetting } from '@mirune/shared/db';
import { parseWorkerSettings } from '@mirune/shared/domain';
import { type RingPlan, createMirakcClient, ringPlanToTsv } from '@mirune/shared/mirakc';
import { redisKeys } from '@mirune/shared/queue';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { applyRevision } from './mirakc-config';
import { publishWorkerSettings, registerWorker } from './workers';

/*
 * 設定の反映（docs/design/skeleton.md §6.4の2〜4）：版をnext/ に置いてreloadの合図を出し、entrypointの結果（apply-result）と
 * recorderの録画を待ってappliedにする。entrypointの代わりにテストがファイルを動かす。
 */

let world: World;
let mock: MockMirakc;
let mockBaseUrl: string;
let stateDir: string;

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const RING_PLAN: RingPlan = {
  version: 1,
  entries: [
    {
      recorder: 'ch_3273801040',
      mirakcServiceId: 3273801040,
      tsFile: '/srv/mirune/ring/hdd0/3273801040.ts',
      dataFile: '/srv/mirune/ring/hdd0/3273801040.json',
      chunkSize: 154009600,
      numChunks: 2339,
      numReserves: 1,
      ringDays: 2,
      sizeBytes: 154009600 * 2339,
    },
  ],
};

beforeAll(async () => {
  world = await startWorld();
  mock = new MockMirakc();
  mockBaseUrl = await mock.start();
}, 240_000);

afterAll(async () => {
  await mock.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(configRevisions);
  mock.reset();
  stateDir = await mkdtemp(join(tmpdir(), 'mirune-state-'));
  // 既定はチューナー別のmirakcの形（新しく入れる環境）。ここでは1プロセスの形を確かめる（チューナー別のmirakcの形は下の試験）
  await writeSetting(world.db, 'mirakc.timeshift_layout', 'single');
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

/** チューナー別のmirakcの形の版のチューナー別のmirakcの一覧（1つ） */
const LAYOUT = {
  version: 1,
  shards: [
    {
      name: 't1',
      tunerId: 1,
      tuner: 'local-pt3-t1',
      port: 40780,
      transportGroup: 'GR25',
      recorders: ['ch_3273801040'],
      mirakcServiceIds: [3273801040],
      yaml: 'server:\n  addrs:\n    - http: 0.0.0.0:40780\n',
      ringPlan: RING_PLAN,
    },
  ],
};

const TUNE_YAML =
  'tuners:\n  - name: local-t1\n    command: mirune-tune /dev/dvb/adapter1/frontend0 {{{channel_type}}} {{{channel}}}\n';

async function insertRevision(
  target: 'mirakc_a' | 'mirakc_b' = 'mirakc_a',
  shards: unknown = null,
  yaml = 'server:\n  addrs:\n    - http: 0.0.0.0:40772\n',
) {
  const [row] = await world.db
    .insert(configRevisions)
    .values({
      target,
      yaml,
      ringPlan: target === 'mirakc_a' ? RING_PLAN : null,
      shards,
      hash: 'x',
      applyMode: 'now',
      scheduledAt: new Date(),
      status: 'pending',
    })
    .returning({ id: configRevisions.id });
  if (row === undefined) throw new Error('版を作れなかった');
  return row.id;
}

/** entrypointのつもり：reloadを見つけたら消し、apply-resultを書く */
async function fakeEntrypoint(status: 'started' | 'failed', delayMs = 100): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await exists(join(stateDir, 'reload'))) {
      await rm(join(stateDir, 'reload'));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      await writeFile(
        join(stateDir, 'apply-result'),
        `status=${status}\nat=${Math.floor(Date.now() / 1000)}\nmessage=test\n`,
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('applyRevision', () => {
  it('next/ に設定とリング計画を置き、reloadを出し、録画が始まったらappliedにする', async () => {
    mock.addRecorder({
      name: 'ch_3273801040',
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: 3273801040,
      recording: true,
    });
    const revisionId = await insertRevision();
    const deps = world.deps({
      client: createMirakcClient({ baseUrl: mockBaseUrl }),
      mirakcStateDir: stateDir,
    });
    const [summary] = await Promise.all([
      applyRevision(deps, revisionId, { timeoutMs: 4_000, pollMs: 50, rollbackWatchMs: 0 }),
      fakeEntrypoint('started'),
    ]);
    expect(summary.outcome).toBe('applied');
    expect(await readFile(join(stateDir, 'next', 'config.yml'), 'utf8')).toContain('40772');
    const plan = JSON.parse(await readFile(join(stateDir, 'next', 'ring-plan.json'), 'utf8')) as {
      entries: unknown[];
    };
    expect(plan.entries).toHaveLength(1);
    expect(await readFile(join(stateDir, 'next', 'ring-plan.tsv'), 'utf8')).toContain(
      '3273801040.ts',
    );
    const [row] = await world.db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.id, revisionId));
    expect(row?.status).toBe('applied');
    expect(row?.appliedAt).not.toBeNull();
  });

  it('古いイメージ（image-featuresにmirune-tuneがない）には、mirune-tuneを使う版を反映しない。印があれば反映する', async () => {
    const revisionId = await insertRevision('mirakc_a', null, TUNE_YAML);
    const deps = world.deps({
      client: createMirakcClient({ baseUrl: mockBaseUrl }),
      mirakcStateDir: stateDir,
    });
    // 印のファイルがない（古いイメージ）
    const blocked = await applyRevision(deps, revisionId, { timeoutMs: 300, pollMs: 50 });
    expect(blocked.outcome).toBe('failed');
    expect(blocked.reason).toContain('全録を作成し直す');
    expect(await exists(join(stateDir, 'next'))).toBe(false);
    expect(await exists(join(stateDir, 'reload'))).toBe(false);
    const [row] = await world.db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.id, revisionId));
    expect(row?.status).toBe('failed');
    const notes = await world.db.select().from(notifications);
    expect(notes[0]?.message).toContain('設定は反映していません');
    // 受信コマンドがmirune-tuneでない設定は、印がなくても反映する（手入力や戻した設定に影響しない）
    mock.addRecorder({
      name: 'ch_3273801040',
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: 3273801040,
      recording: true,
    });
    const plain = await insertRevision();
    const [applied] = await Promise.all([
      applyRevision(deps, plain, { timeoutMs: 4_000, pollMs: 50, rollbackWatchMs: 0 }),
      fakeEntrypoint('started'),
    ]);
    expect(applied.outcome).toBe('applied');
    // 印があれば、mirune-tuneを使う版も反映する
    await writeFile(join(stateDir, 'image-features'), 'mirune-tune\n');
    const tuned = await insertRevision('mirakc_a', null, TUNE_YAML);
    const [ok] = await Promise.all([
      applyRevision(deps, tuned, { timeoutMs: 4_000, pollMs: 50, rollbackWatchMs: 0 }),
      fakeEntrypoint('started'),
    ]);
    expect(ok.outcome).toBe('applied');
  });

  it('反映の結果が時間内に来なければfailedにして通知する', async () => {
    const revisionId = await insertRevision();
    const deps = world.deps({ mirakcStateDir: stateDir });
    const summary = await applyRevision(deps, revisionId, { timeoutMs: 300, pollMs: 50 });
    expect(summary.outcome).toBe('failed');
    const [row] = await world.db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.id, revisionId));
    expect(row?.status).toBe('failed');
    expect(row?.error).toMatch(/確認できなかった/);
    const notes = await world.db.select().from(notifications);
    expect(notes.map((n) => n.kind)).toEqual(['config_apply_failed']);
    expect(notes[0]?.message).toMatch(/反映できませんでした。/);
    expect(notes[0]?.message).not.toMatch(/mirakc|ring/i);
  });

  it('workerを止めて待ちを打ち切ったときは、失敗にも通知にもせず、版をpendingのまま残す', async () => {
    const revisionId = await insertRevision();
    // 入れ替えの結果を待っている途中で止める
    const waiting = new AbortController();
    const run = applyRevision(
      world.deps({ mirakcStateDir: stateDir, stopSignal: waiting.signal }),
      revisionId,
      { timeoutMs: 10_000, pollMs: 50 },
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    waiting.abort();
    expect(await run).toEqual({ revisionId, outcome: 'skipped', reason: 'stopping' });

    // 録画が始まるのを待っている途中で止める（entrypointは入れ替えを済ませている）
    mock.addRecorder({
      name: 'ch_3273801040',
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: 3273801040,
      recording: false,
    });
    const confirming = new AbortController();
    const [summary] = await Promise.all([
      applyRevision(
        world.deps({
          client: createMirakcClient({ baseUrl: mockBaseUrl }),
          mirakcStateDir: stateDir,
          stopSignal: confirming.signal,
        }),
        revisionId,
        { timeoutMs: 10_000, pollMs: 50 },
      ),
      fakeEntrypoint('started').then(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        confirming.abort();
      }),
    ]);
    expect(summary).toEqual({ revisionId, outcome: 'skipped', reason: 'stopping' });

    const [row] = await world.db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.id, revisionId));
    expect(row?.status).toBe('pending');
    expect(await world.db.select().from(notifications)).toEqual([]);
  });

  it('entrypointがfailedを返せばfailedにする。pendingでない版は飛ばす', async () => {
    const revisionId = await insertRevision();
    const deps = world.deps({ mirakcStateDir: stateDir });
    const [summary] = await Promise.all([
      applyRevision(deps, revisionId, { timeoutMs: 4_000, pollMs: 50 }),
      fakeEntrypoint('failed'),
    ]);
    expect(summary.outcome).toBe('failed');
    const again = await applyRevision(deps, revisionId, { timeoutMs: 300, pollMs: 50 });
    expect(again).toEqual({ revisionId, outcome: 'skipped', reason: 'failed' });
  });

  it('動いている設定と同じ中身なら、入れ替えの合図を出さずに反映済みにする', async () => {
    const revisionId = await insertRevision();
    await mkdir(join(stateDir, 'current'));
    await writeFile(
      join(stateDir, 'current', 'config.yml'),
      'server:\n  addrs:\n    - http: 0.0.0.0:40772\n',
    );
    const deps = world.deps({ mirakcStateDir: stateDir });
    const summary = await applyRevision(deps, revisionId, { timeoutMs: 300, pollMs: 50 });
    expect(summary).toEqual({ revisionId, outcome: 'applied', reason: 'unchanged' });
    expect(await exists(join(stateDir, 'reload'))).toBe(false);
    expect(await exists(join(stateDir, 'next'))).toBe(false);
    const [row] = await world.db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.id, revisionId));
    expect(row?.status).toBe('applied');
  });

  it('中身が違えば、current/ があっても入れ替える。入れ替えの合図が残っていれば比べない', async () => {
    await mkdir(join(stateDir, 'current'));
    await writeFile(join(stateDir, 'current', 'config.yml'), 'server: {}\n');
    const first = await insertRevision();
    const deps = world.deps({ mirakcStateDir: stateDir });
    const summary = await applyRevision(deps, first, { timeoutMs: 300, pollMs: 50 });
    expect(summary.outcome).toBe('failed');
    expect(await exists(join(stateDir, 'next', 'config.yml'))).toBe(true);

    // 前の版の合図が残っている（entrypointがまだ入れ替えていない）ときは、current/ が同じでも置く
    await writeFile(
      join(stateDir, 'current', 'config.yml'),
      'server:\n  addrs:\n    - http: 0.0.0.0:40772\n',
    );
    await writeFile(join(stateDir, 'reload'), '');
    const second = await insertRevision();
    const again = await applyRevision(deps, second, { timeoutMs: 300, pollMs: 50 });
    expect(again.outcome).toBe('failed');
    expect(again.reason).toMatch(/確認できなかった/);
  });

  it('Bの版はBの状態ディレクトリに置く。未設定ならfailed', async () => {
    const revisionId = await insertRevision('mirakc_b');
    const none = await applyRevision(world.deps({ mirakcStateDir: stateDir }), revisionId, {
      timeoutMs: 300,
      pollMs: 50,
    });
    expect(none.outcome).toBe('failed');

    const bDir = join(stateDir, 'b');
    await mkdir(bDir);
    const second = await insertRevision('mirakc_b');
    const depsB = world.deps({ mirakcStateDir: stateDir, mirakcBStateDir: bDir });
    const run = applyRevision(depsB, second, {
      timeoutMs: 4_000,
      pollMs: 50,
      rollbackWatchMs: 0,
    });
    // Bのentrypoint
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !(await exists(join(bDir, 'reload')))) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await rm(join(bDir, 'reload'), { force: true });
    await writeFile(
      join(bDir, 'apply-result'),
      `status=started\nat=${Math.floor(Date.now() / 1000)}\n`,
    );
    const summary = await run;
    expect(summary.outcome).toBe('applied');
    expect(await exists(join(bDir, 'next', 'config.yml'))).toBe(true);
    expect(await readFile(join(bDir, 'next', 'ring-plan.tsv'), 'utf8')).toBe('');
  });
});

describe('applyRevision（チューナー別のmirakcの形。docs/design/timeshift-hot-change.md §4.10）', () => {
  beforeEach(async () => {
    await writeSetting(world.db, 'mirakc.timeshift_layout', 'shards');
  });
  const deps = () =>
    world.deps({
      client: createMirakcClient({ baseUrl: mockBaseUrl }),
      mirakcStateDir: stateDir,
    });

  it('チューナー別のmirakcの一覧とチューナー別のmirakcごとの設定をnext/ に置き、reloadを出し、録画が始まったらappliedにする', async () => {
    mock.addRecorder({
      name: 'ch_3273801040',
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: 3273801040,
      recording: true,
    });
    const id = await insertRevision('mirakc_a', LAYOUT);
    // 前に置いた1つの設定は消す
    await mkdir(join(stateDir, 'next'), { recursive: true });
    await writeFile(join(stateDir, 'next', 'config.yml'), 'old\n');
    const entry = fakeEntrypoint('started');
    const summary = await applyRevision(deps(), id, {
      timeoutMs: 5_000,
      pollMs: 20,
      rollbackWatchMs: 0,
    });
    await entry;
    expect(summary.outcome).toBe('applied');
    expect(await readFile(join(stateDir, 'next', 'layout.tsv'), 'utf8')).toBe('t1\t40780\n');
    expect(await readFile(join(stateDir, 'next', 'shards', 't1', 'config.yml'), 'utf8')).toContain(
      '40780',
    );
    expect(await exists(join(stateDir, 'next', 'config.yml'))).toBe(false);
  });

  it('チューナー別のmirakcの一覧のない版（チューナー別のmirakcの形に移す前に作った版）はfailedにする', async () => {
    const id = await insertRevision('mirakc_a', null);
    const summary = await applyRevision(deps(), id, { timeoutMs: 1_000, pollMs: 20 });
    expect(summary.outcome).toBe('failed');
    expect(summary.reason).toContain('チューナーごとの全録の設定がない版');
    expect(await exists(join(stateDir, 'reload'))).toBe(false);
  });

  it('動いているチューナー別のmirakcと同じ中身なら、入れ替えの合図を出さずに反映済みにする', async () => {
    await writeFile(join(stateDir, 'layout.tsv'), 't1\t40780\n');
    const current = join(stateDir, 'shards', 't1', 'current');
    await mkdir(current, { recursive: true });
    await writeFile(join(current, 'config.yml'), LAYOUT.shards[0]?.yaml ?? '');
    await writeFile(join(current, 'ring-plan.tsv'), ringPlanToTsv(RING_PLAN));
    const id = await insertRevision('mirakc_a', LAYOUT);
    const summary = await applyRevision(deps(), id, { timeoutMs: 1_000, pollMs: 20 });
    expect(summary).toMatchObject({ outcome: 'applied', reason: 'unchanged' });
    expect(await exists(join(stateDir, 'reload'))).toBe(false);
  });
});

/** apply-resultを書く（entrypointのつもり） */
async function writeApplyResult(status: 'started' | 'failed', message: string): Promise<void> {
  await writeFile(
    join(stateDir, 'apply-result'),
    `status=${status}\nat=${Math.floor(Date.now() / 1000)}\nmessage=${message}\n`,
  );
}

/** reloadの合図が置かれるのを待って消す（entrypointのつもり） */
async function takeReload(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !(await exists(join(stateDir, 'reload')))) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await rm(join(stateDir, 'reload'), { force: true });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('applyRevision（入れ替えた設定ですぐ落ちて、1つ前の設定に戻ったとき）', () => {
  const ROLLBACK_MESSAGE =
    'チューナーごとの全録の設定で mirakc が起動しなかったので、1 つ前の設定に戻した（t1 ）';
  const deps = () =>
    world.deps({
      client: createMirakcClient({ baseUrl: mockBaseUrl }),
      mirakcStateDir: stateDir,
    });

  /**
   * 版がfailedになり、1つ前の設定で続けていることを通知したかを確かめる。
   *
   * @param revisionId 確かめる版のID
   */
  async function expectRolledBack(revisionId: number): Promise<void> {
    const [row] = await world.db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.id, revisionId));
    expect(row?.status).toBe('failed');
    expect(row?.appliedAt).toBeNull();
    expect(row?.error).toContain('1 つ前の設定に戻した');
    const notes = await world.db.select().from(notifications);
    expect(notes.map((n) => n.kind)).toEqual(['config_apply_failed']);
    expect(notes[0]?.message).toContain('1つ前の設定で全録を継続しています');
    expect(notes[0]?.message).not.toMatch(/mirakc|ring/i);
  }

  it('startedのあとにfailedに変わり、戻した設定で録画中に戻っても、appliedにせずfailedにする（チューナー別の形）', async () => {
    await writeSetting(world.db, 'mirakc.timeshift_layout', 'shards');
    // 入れ替えた設定では録画が始まらない
    mock.addRecorder({
      name: 'ch_3273801040',
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: 3273801040,
      recording: false,
    });
    const id = await insertRevision('mirakc_a', LAYOUT);
    const entry = (async () => {
      await takeReload();
      await writeApplyResult(
        'started',
        '反映した設定でチューナーごとの全録を起動した（起こし直したもの： t1）',
      );
      await sleep(300);
      // チューナー別のmirakcがすぐ落ち、1つ前の設定に戻した。戻した古い設定で録画中に戻る
      await writeApplyResult('failed', ROLLBACK_MESSAGE);
      mock.reset();
      mock.addRecorder({
        name: 'ch_3273801040',
        serviceId: 1040,
        networkId: 32738,
        mirakcServiceId: 3273801040,
        recording: true,
      });
    })();
    const summary = await applyRevision(deps(), id, { timeoutMs: 5_000, pollMs: 20 });
    await entry;
    expect(summary).toMatchObject({ outcome: 'failed' });
    await expectRolledBack(id);
  });

  it('録画中を確かめたあと、戻しの見張りの間にfailedに変われば、failedにする', async () => {
    mock.addRecorder({
      name: 'ch_3273801040',
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: 3273801040,
      recording: true,
    });
    const id = await insertRevision();
    const entry = (async () => {
      await takeReload();
      await writeApplyResult('started', '反映した設定で mirakc を起動した');
      await sleep(500);
      await writeApplyResult('failed', 'mirakc が起動しなかったので 1 つ前の設定に戻した');
    })();
    const summary = await applyRevision(deps(), id, {
      timeoutMs: 5_000,
      pollMs: 20,
      rollbackWatchMs: 3_000,
    });
    await entry;
    expect(summary).toMatchObject({ outcome: 'failed' });
    await expectRolledBack(id);
  });

  it('戻しの見張りの間にfailedに変わらなければ、appliedにする', async () => {
    mock.addRecorder({
      name: 'ch_3273801040',
      serviceId: 1040,
      networkId: 32738,
      mirakcServiceId: 3273801040,
      recording: true,
    });
    const id = await insertRevision();
    const begin = Date.now();
    const [summary] = await Promise.all([
      applyRevision(deps(), id, { timeoutMs: 5_000, pollMs: 20, rollbackWatchMs: 1_500 }),
      fakeEntrypoint('started'),
    ]);
    expect(summary.outcome).toBe('applied');
    // startedのat（秒に切り捨て）から見張るので、少なくとも0.5秒は待つ
    expect(Date.now() - begin).toBeGreaterThanOrEqual(500);
    expect(await world.db.select().from(notifications)).toEqual([]);
  });

  it('startedを読む前にfailed（戻した）になっていても、1つ前の設定で続けていることを通知する', async () => {
    const id = await insertRevision();
    const entry = (async () => {
      await takeReload();
      await writeApplyResult('failed', 'mirakc が起動しなかったので 1 つ前の設定に戻した');
    })();
    const summary = await applyRevision(deps(), id, { timeoutMs: 4_000, pollMs: 20 });
    await entry;
    expect(summary).toMatchObject({ outcome: 'failed' });
    await expectRolledBack(id);
  });
});

describe('変換ワーカーの登録', () => {
  it('起動時に自分の行を作り、設定をRedisに写す。2回目は設定の列を上書きしない', async () => {
    const deps = world.deps();
    const identity = {
      name: 'server1',
      roles: ['coordinator', 'encoder'],
      flavor: 'nvidia' as const,
      concurrency: 1,
    };
    await registerWorker(deps, identity);
    const [row] = await world.db.select().from(workers).where(eq(workers.name, 'server1'));
    expect(row?.encodeBackend).toBe('nvenc');
    expect(row?.concurrency).toBe(1);
    expect(row?.status).toBe('online');

    // 設定画面が同時数を変えた
    await world.db.update(workers).set({ concurrency: 3 }).where(eq(workers.name, 'server1'));
    await registerWorker(deps, { ...identity, concurrency: 1 });
    const [again] = await world.db.select().from(workers).where(eq(workers.name, 'server1'));
    expect(again?.concurrency).toBe(3);

    const published = parseWorkerSettings(
      await world.redis.hgetall(redisKeys.workerSettings('server1')),
    );
    expect(published).toEqual({
      encodeBackend: 'nvenc',
      streamBackend: 'auto',
      concurrency: 3,
      // ソフトウェアへの切り替え（既定は切）
      softwareFallback: false,
      windowStart: null,
      windowEnd: null,
      // CM解析を同時に行う番組数の上限（既定1。cm-detection.md §4.22）
      cmDetectConcurrency: 1,
    });
    expect(await publishWorkerSettings(deps, 'nobody')).toBeNull();
  });
});
