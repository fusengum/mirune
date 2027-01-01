import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  channels,
  configRevisions,
  keeps,
  notifications,
  programMedia,
  programs,
  reservations,
  readSetting,
  stationLogos,
  createViewer,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { tinyPng } from '../testing/logo-fixture';
import { type World, startWorld } from '../testing/world';
import { parseAdminArgs } from './args';
import { runCommand } from './commands';
import { withRecording } from '@mirune/shared/testing';

/*
 * 管理コマンドの結合テスト：チューナーの切り替え（全録を日テレだけにし、もう1本のチューナーを予約・視聴用にして
 * mirakc Bの設定を作る）を、本物のPostgresで通す。
 */

let world: World;
let root: string;
let output: string[];
let enqueued: string[][];
let purgeRequests: (number | null)[];

// mirakcの /api/services の形（本物の応答と同じ項目）
const services = [
  {
    id: 3273601024,
    networkId: 32736,
    serviceId: 1024,
    type: 1,
    name: 'NHK総合１',
    remoteControlKeyId: 1,
    logoId: 0,
    channel: { type: 'GR', channel: '27' },
  },
  {
    id: 3273601025,
    networkId: 32736,
    serviceId: 1025,
    type: 1,
    name: 'NHK総合２',
    remoteControlKeyId: 1,
    channel: { type: 'GR', channel: '27' },
  },
  {
    id: 3273801040,
    networkId: 32738,
    serviceId: 1040,
    type: 1,
    name: '日テレ１',
    remoteControlKeyId: 4,
    logoId: 17,
    channel: { type: 'GR', channel: '25' },
  },
  {
    id: 3274201064,
    networkId: 32742,
    serviceId: 1064,
    type: 1,
    name: 'テレビ朝日',
    remoteControlKeyId: 5,
    logoId: 1,
    channel: { type: 'GR', channel: '24' },
  },
];

beforeAll(async () => {
  world = await startWorld();
  root = await mkdtemp(join(tmpdir(), 'mirune-cli-'));
}, 240_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(channels);
  await world.db.delete(stationLogos);
  output = [];
  enqueued = [];
  purgeRequests = [];
  await rm(join(root, 'a'), { recursive: true, force: true });
  await rm(join(root, 'b'), { recursive: true, force: true });
  // 既定はチューナー別のmirakcの形（新しく入れる環境）。ここでは1プロセスの形を確かめる（チューナー別のmirakcの形は下の試験）
  await writeSetting(world.db, 'mirakc.timeshift_layout', 'single');
});

const run = (...argv: string[]) =>
  runCommand(parseAdminArgs(argv), {
    db: world.db,
    mirakcADir: join(root, 'a'),
    mirakcBDir: join(root, 'b'),
    print: (line) => output.push(line),
    enqueueLogos: (groups) => {
      enqueued.push(groups);
      return Promise.resolve();
    },
    enqueuePurgeDetached: (serviceId) => {
      purgeRequests.push(serviceId);
      return Promise.resolve();
    },
  });

async function setUpSplitTuners() {
  await run('host', 'add', '--name', 'local', '--kind', 'local');
  await run(
    'tuner',
    'add',
    '--host',
    'local',
    '--name',
    'pt3-t1',
    '--band',
    'gr',
    '--role',
    'timeshift',
    '--command',
    'recdvb --dev 1 {{{channel}}} {{{duration}}} -',
  );
  await run(
    'tuner',
    'add',
    '--host',
    'local',
    '--name',
    'pt3-t3',
    '--band',
    'gr',
    '--role',
    'timeshift',
    '--command',
    'recdvb --dev 3 {{{channel}}} {{{duration}}} -',
  );
  await run(
    'storage',
    'add',
    '--name',
    'ring-server1',
    '--kind',
    'ring',
    '--path',
    '/srv/mirune/ring/server1',
  );
  const file = join(root, 'services.json');
  await writeFile(file, JSON.stringify(services));
  await run('channel', 'import', '--from-file', file, '--storage', 'ring-server1');
  // 切り替え前：2局を全録
  await run('channel', 'set', '--service', '3273601024', '--timeshift');
  await run('channel', 'set', '--service', '3273801040', '--timeshift');
}

describe('チューナーの切り替え', () => {
  it('取り込みでリモコンのキーが入り、一覧に3桁の番号が出る', async () => {
    await setUpSplitTuners();
    const rows = await world.db.select().from(channels);
    expect(rows.find((r) => r.mirakcServiceId === 3274201064)?.remoteControlKeyId).toBe(5);
    output = [];
    await run('channel', 'list');
    const text = output.join('\n');
    expect(text).toContain('番号');
    expect(text).toMatch(/3274201064\s+051\s+テレビ朝日/);
    expect(text).toMatch(/3273601025\s+012\s+NHK総合２/);
  });

  it('全録を日テレだけにし、pt3-t3を予約・視聴用にして、AとBの設定を作り直す', async () => {
    await setUpSplitTuners();
    // NHK総合は全録をやめる（全録は日テレだけ）
    await run('channel', 'set', '--service', '3273601024', '--no-timeshift');
    await run('tuner', 'set', '--host', 'local', '--name', 'pt3-t3', '--role', 'reserve');
    output = [];

    await run('mirakc', 'generate', '--target', 'a');
    await run('mirakc', 'generate', '--target', 'b', '--reload');

    const a = await readFile(join(root, 'a', 'next', 'config.yml'), 'utf8');
    expect(a).toContain('name: local-pt3-t1');
    expect(a).not.toContain('local-pt3-t3');
    expect(a).toContain('ch_3273801040:');
    expect(a).not.toContain('ch_3273601024:');
    expect(a).toContain('decode-filter');

    const b = await readFile(join(root, 'b', 'next', 'config.yml'), 'utf8');
    expect(b).toContain('http: 0.0.0.0:40773');
    expect(b).toContain('name: local-pt3-t3');
    expect(b).not.toContain('local-pt3-t1');
    // 地デジの全局（全録の日テレも、視聴のために含める）。全録は持たず、予約録画の置き場と復号を持つ
    for (const channel of ['"24"', '"25"', '"27"']) expect(b).toContain(`channel: ${channel}`);
    expect(b).not.toContain('timeshift');
    expect(b).toContain('decode-filter');
    expect(b).toContain('basedir: /srv/mirune/archive');
    expect(b).toContain('update-schedules');
    // Bはリングを持たないが、entrypointが設定を入れ替えられるよう、空の計画を置く
    expect(await readFile(join(root, 'b', 'next', 'ring-plan.tsv'), 'utf8')).toBe('');
    expect(JSON.parse(await readFile(join(root, 'b', 'next', 'ring-plan.json'), 'utf8'))).toEqual({
      version: 1,
      entries: [],
    });
    // Bの反映の合図はBの状態ディレクトリに置く。Aの状態ディレクトリには置かない
    await expect(stat(join(root, 'b', 'reload'))).resolves.toBeDefined();
    await expect(stat(join(root, 'a', 'reload'))).rejects.toThrow();
    expect(output.join('\n')).toContain('全録には影響しない');
  });

  it('チューナー別のmirakcの形なら、Aはチューナー別のmirakcごとの設定（next/layout.tsv、next/shards/<名前>/）を置く', async () => {
    await setUpSplitTuners();
    await writeSetting(world.db, 'mirakc.timeshift_layout', 'shards');
    output = [];
    await run('mirakc', 'generate', '--target', 'a', '--reload');
    const layout = await readFile(join(root, 'a', 'next', 'layout.tsv'), 'utf8');
    const names = layout
      .trim()
      .split('\n')
      .map((line) => line.split('\t')[0] ?? '');
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const config = await readFile(join(root, 'a', 'next', 'shards', name, 'config.yml'), 'utf8');
      expect(config).toContain(`cache-dir: /var/lib/mirakc/shards/${name}/epg`);
      await expect(
        stat(join(root, 'a', 'next', 'shards', name, 'ring-plan.tsv')),
      ).resolves.toBeDefined();
    }
    // 1つの設定は置かない（entrypointは一覧があればチューナー別のmirakcの形とみなすが、紛らわしいので残さない）
    await expect(stat(join(root, 'a', 'next', 'config.yml'))).rejects.toThrow();
    await expect(stat(join(root, 'a', 'reload'))).resolves.toBeDefined();
    expect(output.join('\n')).toContain('中身が変わったチューナー別のmirakcだけが再起動');
  });

  it('--at-maintenance：全録の設定が反映中のものと違うときだけ、次のメンテナンス時刻に反映する版を作る。next/と合図は置かない', async () => {
    await setUpSplitTuners();
    await writeSetting(world.db, 'mirakc.timeshift_layout', 'shards');
    const a = join(root, 'a');
    // 反映中の設定を、今の設定で作ったものにする（entrypointが入れ替えた後の形）
    await run('mirakc', 'generate', '--target', 'a');
    const layout = await readFile(join(a, 'next', 'layout.tsv'), 'utf8');
    await writeFile(join(a, 'layout.tsv'), layout);
    const names = layout
      .trim()
      .split('\n')
      .map((line) => line.split('\t')[0] ?? '');
    for (const name of names) {
      await mkdir(join(a, 'shards', name, 'current'), { recursive: true });
      for (const file of ['config.yml', 'ring-plan.tsv']) {
        await writeFile(
          join(a, 'shards', name, 'current', file),
          await readFile(join(a, 'next', 'shards', name, file), 'utf8'),
        );
      }
    }
    await rm(join(a, 'next'), { recursive: true, force: true });
    const queued: [number, number[], number | undefined][] = [];
    const runAt = () =>
      runCommand(parseAdminArgs(['mirakc', 'generate', '--target', 'a', '--at-maintenance']), {
        db: world.db,
        mirakcADir: a,
        mirakcBDir: join(root, 'b'),
        print: (line) => output.push(line),
        enqueueMirakcConfig: (id, superseded, delayMs) => {
          queued.push([id, superseded, delayMs]);
          return Promise.resolve();
        },
      });
    const revisionsA = () =>
      world.db
        .select()
        .from(configRevisions)
        .where(eq(configRevisions.target, 'mirakc_a'))
        .orderBy(configRevisions.id);

    output = [];
    await runAt();
    expect(output.join('\n')).toContain('反映中の全録の設定と同じなので、版は作らない');
    expect(await revisionsA()).toHaveLength(0);

    // 新しいバージョンで設定の中身が変わった（反映中のものが古い）
    const first = names[0] ?? '';
    await writeFile(join(a, 'shards', first, 'current', 'config.yml'), 'server: {}\n');
    const before = Date.now();
    output = [];
    await runAt();
    const [created] = await revisionsA();
    expect(created?.status).toBe('pending');
    expect(created?.applyMode).toBe('maintenance');
    const scheduled = created?.scheduledAt?.getTime() ?? 0;
    expect(scheduled).toBeGreaterThan(before);
    expect(scheduled - before).toBeLessThanOrEqual(24 * 3_600_000);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.[0]).toBe(created?.id);
    expect(queued[0]?.[2]).toBeGreaterThan(0);
    expect(output.join('\n')).toContain('に反映する版を作った');
    await expect(stat(join(a, 'next'))).rejects.toThrow();
    await expect(stat(join(a, 'reload'))).rejects.toThrow();

    // 同じ版が反映を待っていれば、作り直さない
    output = [];
    await runAt();
    expect(output.join('\n')).toContain('反映を待っている全録の設定と同じなので、版は作らない');
    expect(await revisionsA()).toHaveLength(1);

    // 設定の保存で作った、もっと早い反映待ちを置き換えるときは、その時刻を使う
    const soon = new Date(Date.now() + 60_000);
    await world.db
      .update(configRevisions)
      .set({ yaml: 'old', applyMode: 'now', scheduledAt: soon })
      .where(eq(configRevisions.id, created?.id ?? 0));
    await runAt();
    const [old, replaced] = await revisionsA();
    expect(old?.status).toBe('superseded');
    expect(replaced?.status).toBe('pending');
    expect(replaced?.applyMode).toBe('now');
    expect(replaced?.scheduledAt?.getTime()).toBe(soon.getTime());
    expect(queued[1]?.[1]).toEqual([created?.id]);
  });

  it('移行：statusは設定と動いている形、prepareはチューナー別のmirakcの設定と印を置き（合図は置かない）、commitはチューナー別のmirakcの形で動いていれば設定を変える', async () => {
    await setUpSplitTuners();
    const a = join(root, 'a');
    await mkdir(join(a, 'current'), { recursive: true });
    await writeFile(join(a, 'current', 'config.yml'), 'server: {}\n');
    output = [];
    await run('mirakc', 'migrate', '--step', 'status');
    expect(output).toEqual(['setting=single', 'running=single']);

    await run('mirakc', 'migrate', '--step', 'prepare');
    await expect(stat(join(a, 'next', 'layout.tsv'))).resolves.toBeDefined();
    await expect(stat(join(a, 'migrate-to-shards'))).resolves.toBeDefined();
    await expect(stat(join(a, 'reload'))).rejects.toThrow();

    // 作り直した全録が、まだチューナー別のmirakcの形に移っていない
    await expect(run('mirakc', 'migrate', '--step', 'commit')).rejects.toThrow(
      /チューナー別のmirakcの形に移っていない/,
    );
    expect(await readSetting(world.db, 'mirakc.timeshift_layout')).toBe('single');

    // 移った（entrypointがlayout.tsvを置いた）
    await run('mirakc', 'migrate', '--step', 'prepare');
    await writeFile(join(a, 'layout.tsv'), await readFile(join(a, 'next', 'layout.tsv'), 'utf8'));
    await rm(join(a, 'migrate-to-shards'));
    await run('mirakc', 'migrate', '--step', 'commit');
    expect(await readSetting(world.db, 'mirakc.timeshift_layout')).toBe('shards');
    // 移したチューナー別のmirakcの一覧を、反映済みの版として残す（次の保存のポートの基準）
    const [revision] = await world.db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.target, 'mirakc_a'));
    expect(revision?.status).toBe('applied');
    expect((revision?.shards as { shards?: unknown[] } | null)?.shards?.length).toBeGreaterThan(0);

    // すでにチューナー別のmirakcの形なら準備しない
    await expect(run('mirakc', 'migrate', '--step', 'prepare')).rejects.toThrow(
      /すでにチューナー別のmirakcの形/,
    );
  });

  it('動いているmirakcのイメージにmirune-tuneの印がなければ、mirune-tuneを使う設定は作らない（終了コード6）。印があれば作る。戻した設定は影響を受けない', async () => {
    await setUpSplitTuners();
    await run(
      'tuner',
      'add',
      '--host',
      'local',
      '--name',
      'pt3-t1',
      '--band',
      'gr',
      '--role',
      'timeshift',
      '--command',
      'mirune-tune /dev/dvb/adapter1/frontend0 {{{channel_type}}} {{{channel}}}',
    );
    for (const mode of [[], ['--at-maintenance'], ['--reload'], ['--reload-if-changed']]) {
      await expect(run('mirakc', 'generate', '--target', 'a', ...mode)).rejects.toMatchObject({
        name: 'CommandExit',
        code: 6,
        message: expect.stringContaining('全録を作成し直す') as string,
      });
    }
    expect(await stat(join(root, 'a', 'next')).catch(() => null)).toBeNull();
    expect(await stat(join(root, 'a', 'reload')).catch(() => null)).toBeNull();
    // --outは試し書きなので守らない
    await run('mirakc', 'generate', '--target', 'a', '--out', join(root, 'preview'));
    expect(await readFile(join(root, 'preview', 'config.yml'), 'utf8')).toContain('mirune-tune');
    // 印があれば作る
    await mkdir(join(root, 'a'), { recursive: true });
    await writeFile(join(root, 'a', 'image-features'), 'mirune-tune\n');
    await run('mirakc', 'generate', '--target', 'a');
    expect(await readFile(join(root, 'a', 'next', 'config.yml'), 'utf8')).toContain('mirune-tune');
    // 戻した設定（recdvb）は、印がなくても作れる
    await rm(join(root, 'a', 'image-features'));
    await rm(join(root, 'a', 'next'), { recursive: true });
    await run('tuner', 'command-revert');
    await run('mirakc', 'generate', '--target', 'a');
    expect(await readFile(join(root, 'a', 'next', 'config.yml'), 'utf8')).toContain(
      'recdvb --dev 1',
    );
  });

  it('mirune-tuneの形の受信コマンドがmirakcの設定に出て、tuner command-revertで型どおりのものだけ戻る（設定の違いも出る）', async () => {
    await setUpSplitTuners();
    const tune = (device: string) => `mirune-tune ${device} {{{channel_type}}} {{{channel}}}`;
    for (const [name, command] of [
      ['pt3-t1', tune('/dev/dvb/adapter1/frontend0')],
      ['pt3-t3', 'my-recorder --ch {{{channel}}}'],
    ] as const) {
      await run(
        'tuner',
        'add',
        '--host',
        'local',
        '--name',
        name,
        '--band',
        'gr',
        '--role',
        'timeshift',
        '--command',
        command,
      );
    }
    // 新しいイメージのmirakc（受信の道具の印がある）
    await mkdir(join(root, 'a'), { recursive: true });
    await writeFile(join(root, 'a', 'image-features'), 'mirune-tune\n');
    await run('mirakc', 'generate', '--target', 'a');
    const before = await readFile(join(root, 'a', 'next', 'config.yml'), 'utf8');
    expect(before).toContain(
      'mirune-tune /dev/dvb/adapter1/frontend0 {{{channel_type}}} {{{channel}}}',
    );

    // 反映中の設定を今の版にしてから戻すと、設定の違いが出る
    await mkdir(join(root, 'a', 'current'), { recursive: true });
    await writeFile(join(root, 'a', 'current', 'config.yml'), before);
    output = [];
    await run('tuner', 'command-revert');
    expect(output.join('\n')).toContain('1台');
    await run('tuner', 'list');
    expect(output.join('\n')).toContain('recdvb --dev 1 {{{channel}}} {{{duration}}} -');
    expect(output.join('\n')).toContain('my-recorder --ch {{{channel}}}');
    await run('mirakc', 'generate', '--target', 'a', '--reload-if-changed');
    await expect(stat(join(root, 'a', 'reload'))).resolves.toBeDefined();
    const after = await readFile(join(root, 'a', 'next', 'config.yml'), 'utf8');
    expect(after).toContain('recdvb --dev 1');
    expect(after).not.toContain('mirune-tune');
  });

  it('--reload-if-changedは、反映中の設定（current/）と違うときだけ反映の合図を置く', async () => {
    await setUpSplitTuners();
    await run('channel', 'set', '--service', '3273601024', '--no-timeshift');
    await run('tuner', 'set', '--host', 'local', '--name', 'pt3-t3', '--role', 'reserve');

    // 反映中の設定がない（まだ一度も反映していない）なら置く
    await run('mirakc', 'generate', '--target', 'b', '--reload-if-changed');
    await expect(stat(join(root, 'b', 'reload'))).resolves.toBeDefined();

    // 反映中の設定が古い（予約録画の置き場がない）なら置く
    await rm(join(root, 'b', 'reload'));
    await mkdir(join(root, 'b', 'current'), { recursive: true });
    await writeFile(join(root, 'b', 'current', 'config.yml'), 'server: {}\n');
    await run('mirakc', 'generate', '--target', 'b', '--reload-if-changed');
    await expect(stat(join(root, 'b', 'reload'))).resolves.toBeDefined();

    // 同じなら置かない
    await rm(join(root, 'b', 'reload'));
    await writeFile(
      join(root, 'b', 'current', 'config.yml'),
      await readFile(join(root, 'b', 'next', 'config.yml'), 'utf8'),
    );
    output = [];
    await run('mirakc', 'generate', '--target', 'b', '--reload-if-changed');
    await expect(stat(join(root, 'b', 'reload'))).rejects.toThrow();
    expect(output.join('\n')).toContain('反映の合図は置かない');
  });

  it('--reload-if-changedで反映が要るとき、予約録画中なら合図を置かず版をpendingで積む。なければすぐ反映', async () => {
    await setUpSplitTuners();
    await run('channel', 'set', '--service', '3273601024', '--no-timeshift');
    await run('tuner', 'set', '--host', 'local', '--name', 'pt3-t3', '--role', 'reserve');
    const queued: [number, number[]][] = [];
    const runB = () =>
      runCommand(parseAdminArgs(['mirakc', 'generate', '--target', 'b', '--reload-if-changed']), {
        db: world.db,
        mirakcADir: join(root, 'a'),
        mirakcBDir: join(root, 'b'),
        print: (line) => output.push(line),
        enqueueMirakcConfig: (id, superseded) => {
          queued.push([id, superseded]);
          return Promise.resolve();
        },
      });

    const [channel] = await world.db.select().from(channels).limit(1);
    const start = new Date(Date.now() - 10 * 60_000);
    const end = new Date(Date.now() + 20 * 60_000);
    const [program] = await world.db
      .insert(programs)
      .values({
        mirakcProgramId: 910_000_000_001,
        channelId: channel?.id ?? 0,
        eventId: 1,
        startAt: start,
        endAt: end,
        durationMs: 30 * 60_000,
        name: '録画中',
      })
      .returning({ id: programs.id });
    await world.db.insert(reservations).values({
      programId: program?.id ?? 0,
      channelId: channel?.id ?? 0,
      mode: 'tuner',
      backend: 'mirakc',
      status: 'recording',
      startAt: start,
      endAt: end,
    });

    // 更新のコマンドが使う判定：設定の反映を延ばす条件と同じ
    output = [];
    await run('mirakc', 'reserve-busy');
    expect(output).toEqual(['busy=yes']);

    await runB();
    await expect(stat(join(root, 'b', 'reload'))).rejects.toThrow();
    expect(output.join('\n')).toContain(
      '予約録画中のため、予約・視聴用の設定は録画が終わってから反映します。',
    );
    const [revision] = await world.db
      .select()
      .from(configRevisions)
      .where(eq(configRevisions.target, 'mirakc_b'));
    expect(revision?.status).toBe('pending');
    expect(queued).toEqual([[revision?.id, []]]);

    // 録画が終われば、すぐ反映する
    await world.db.update(reservations).set({ status: 'finished' });
    output = [];
    await run('mirakc', 'reserve-busy');
    expect(output).toEqual(['busy=no']);
    await runB();
    await expect(stat(join(root, 'b', 'reload'))).resolves.toBeDefined();
    expect(queued).toHaveLength(1);
  });

  it('--targetを付けないとAとBの両方を作り、両方に反映の合図を置く。Bを作らない構成ではAのみ', async () => {
    await setUpSplitTuners();
    await run('channel', 'set', '--service', '3273601024', '--no-timeshift');
    await run('tuner', 'set', '--host', 'local', '--name', 'pt3-t3', '--role', 'reserve');
    await run('mirakc', 'generate', '--reload');
    expect(await readFile(join(root, 'a', 'next', 'config.yml'), 'utf8')).toContain('local-pt3-t1');
    expect(await readFile(join(root, 'b', 'next', 'config.yml'), 'utf8')).toContain('local-pt3-t3');
    await expect(stat(join(root, 'a', 'reload'))).resolves.toBeDefined();
    await expect(stat(join(root, 'b', 'reload'))).resolves.toBeDefined();

    await rm(join(root, 'b'), { recursive: true, force: true });
    await writeSetting(world.db, 'deployment.manage_mirakc_b', false);
    await run('mirakc', 'generate');
    await expect(stat(join(root, 'b', 'next'))).rejects.toThrow();
  });

  it('Aの設定は、全録用のチューナーがなければ作らない（同じチューナーをAとBに入れない）', async () => {
    await setUpSplitTuners();
    await run('tuner', 'set', '--host', 'local', '--name', 'pt3-t3', '--role', 'reserve');
    // 全録の局が2局で、全録用のチューナーが1本だけでは足りない
    await expect(run('mirakc', 'generate', '--target', 'a')).rejects.toThrow('設定を作れない');
    expect(output.join('\n')).toContain('足りない');
  });

  it('予約・視聴用を管理しない設定のときは、Bの設定を作らない', async () => {
    await setUpSplitTuners();
    await run('tuner', 'set', '--host', 'local', '--name', 'pt3-t3', '--role', 'reserve');
    await writeSetting(world.db, 'deployment.manage_mirakc_b', false);
    await expect(run('mirakc', 'generate', '--target', 'b')).rejects.toThrow('作らない構成');
    await mkdir(join(root, 'b'), { recursive: true });
    await expect(stat(join(root, 'b', 'next'))).rejects.toThrow();
  });

  it('存在しないチューナーの用途は変えられない', async () => {
    await setUpSplitTuners();
    await expect(
      run('tuner', 'set', '--host', 'local', '--name', 'nothing', '--role', 'reserve'),
    ).rejects.toThrow('がない');
  });
});

describe('局ロゴ', () => {
  const logo = (nid: number, id: number, type: number, version = 1) => ({
    networkId: nid,
    logoId: id,
    logoType: type,
    logoVersion: version,
    png: tinyPng(type === 5 ? 64 : 72, 36),
  });

  it('取り込みで局ロゴのIDが入る（NHKの0も入る）。取り込み直しても、値がなければ消さない', async () => {
    await setUpSplitTuners();
    const logoOf = async (id: number) =>
      (await world.db.select().from(channels).where(eq(channels.mirakcServiceId, id)))[0]?.logoId;
    expect(await logoOf(3273601024)).toBe(0);
    expect(await logoOf(3273801040)).toBe(17);
    expect(await logoOf(3274201064)).toBe(1);
    // 一覧にlogoIdがなくなっても、入っている値は残す
    const file = join(root, 'services-no-logo.json');
    await writeFile(file, JSON.stringify(services.map((s) => ({ ...s, logoId: undefined }))));
    await run('channel', 'import', '--from-file', file);
    expect(await logoOf(3273801040)).toBe(17);
    expect(await logoOf(3273601024)).toBe(0);
  });

  it('logos collect：足りない電波のみ頼む。--groupで1電波、--allですべて', async () => {
    await setUpSplitTuners();
    await run('logos', 'collect');
    // 3電波（GR27、GR25、GR24）。ロゴが1つもない
    expect(enqueued).toHaveLength(1);
    expect([...(enqueued[0] ?? [])].sort()).toEqual(['GR24', 'GR25', 'GR27']);
    const text = output.join('\n');
    expect(text).toContain('3電波の局ロゴの収集をworkerに頼んだ');
    expect(text).toMatch(/GR25\s+全録の録画（チューナーなし）\s+足りない/);
    expect(text).toMatch(/GR24\s+予約・視聴用のチューナー\s+足りない/);
    expect(text).toContain('毎時41分');

    // 日テレ（GR25）のロゴがそろうと、足りない電波から外れる。--allなら含む
    await world.db.insert(stationLogos).values(logo(32738, 17, 5));
    enqueued = [];
    await run('logos', 'collect');
    expect([...(enqueued[0] ?? [])].sort()).toEqual(['GR24', 'GR27']);
    enqueued = [];
    await run('logos', 'collect', '--all');
    expect([...(enqueued[0] ?? [])].sort()).toEqual(['GR24', 'GR25', 'GR27']);
    enqueued = [];
    await run('logos', 'collect', '--group', 'GR25');
    expect(enqueued).toEqual([['GR25']]);
  });

  it('logos collect：電波の名前が違う、集めるものがない、キューにつなげないときは理由を伝える', async () => {
    await setUpSplitTuners();
    await expect(run('logos', 'collect', '--group', 'GR99')).rejects.toThrow('電波GR99がない');
    await world.db
      .insert(stationLogos)
      .values([logo(32736, 0, 3), logo(32738, 17, 5), logo(32742, 1, 5)]);
    output = [];
    await run('logos', 'collect');
    expect(output.join('\n')).toContain('集める電波がない');
    expect(enqueued).toEqual([]);
    await expect(
      runCommand(parseAdminArgs(['logos', 'collect', '--all']), {
        db: world.db,
        mirakcADir: root,
        mirakcBDir: root,
        print: () => undefined,
      }),
    ).rejects.toThrow('REDIS_URL');
  });

  it('logos collect：局ロゴのIDのある局がなければ、そう伝える', async () => {
    await world.db.delete(channels);
    await run('logos', 'collect');
    expect(output.join('\n')).toContain('局ロゴのIDのある局がない');
  });

  it('logos list：集めたロゴ（局、種類、大きさ、版、日時）と、番組表に出せるロゴのない局', async () => {
    await setUpSplitTuners();
    await world.db
      .insert(stationLogos)
      .values([logo(32738, 17, 5, 9), logo(32738, 17, 3, 9), logo(32738, 17, 0, 9)]);
    await run('logos', 'list');
    const text = output.join('\n');
    expect(text).toMatch(/日テレ１\s+17\s+0\s+72x36\s+9\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    expect(text).toMatch(/日テレ１\s+17\s+5\s+64x36\s+9\s+○/);
    // 種類0は表示向けではないので、「表示」の印は付かない
    expect(text).not.toMatch(/\s0\s+72x36\s+9\s+○/);
    expect(text).toContain('番組表に出せる局ロゴがない局');
    expect(text).toMatch(/テレビ朝日\s+未収集/);
    expect(text).toMatch(/NHK総合１\s+未収集/);
    expect(text).toMatch(/NHK総合２\s+局ロゴのIDが分からない/);
  });

  it('logos list：何も集めていないとき、局ロゴのIDが分からない局には、そう伝える', async () => {
    await world.db.insert(channels).values({
      networkId: 32739,
      serviceId: 1048,
      mirakcServiceId: 3273901048,
      name: 'TBS',
      type: 'GR',
      channel: '22',
      transportGroup: 'GR22',
    });
    await run('logos', 'list');
    const text = output.join('\n');
    expect(text).toContain('集めた局ロゴはない');
    expect(text).toMatch(/TBS\s+局ロゴのIDが分からない/);
  });
});

describe('利用者の行', () => {
  beforeEach(async () => {
    await world.db.delete(users);
    await createViewer(world.db, {
      name: 'はるか',
      color: 'red',
      pinHash: 'scrypt$1$1$1$c2FsdA==$aGFzaA==',
    });
    await createViewer(world.db, { name: 'そら', color: 'purple', pinHash: null });
  });

  it('viewer listに、番号と名前と役割とPINの有無が出る', async () => {
    await run('viewer', 'list');
    const text = output.join('\n');
    expect(text).toMatch(/1\s+はるか\s+標準\s+あり/);
    expect(text).toMatch(/2\s+そら\s+標準\s+なし/);
  });

  it('viewer pin-offでPINを外し、その人の端末の印の世代が進む', async () => {
    await run('viewer', 'pin-off', 'はるか');
    const [row] = await world.db.select().from(users).where(eq(users.displayName, 'はるか'));
    expect(row?.pinHash).toBeNull();
    expect(row?.pinChangedAt).not.toBeNull();
    output = [];
    await run('viewer', 'pin-off', '2');
    expect(output.join('\n')).toContain('PINはない');
    await expect(run('viewer', 'pin-off', 'いない人')).rejects.toThrow('見つからない');
  });

  it('viewer migrate-previewは数を出し、何も変えない', async () => {
    await run('viewer', 'migrate-preview');
    const text = output.join('\n');
    expect(text).toMatch(/続きの位置：0/);
    expect(text).toMatch(/残した番組：0/);
    expect(text).toMatch(/キャプチャ：0/);
    expect(await world.db.select().from(users)).toHaveLength(2);
  });
});

describe('受信コマンドの手入力の許可', () => {
  beforeEach(async () => {
    await writeSetting(world.db, 'tuner.custom_command', false);
  });

  it('既定は許可しない。custom-command-onで許可し、custom-command-offで戻す。statusに出る', async () => {
    await run('access', 'status');
    expect(output.join('\n')).toContain('受信コマンドの手入力：許可しない');
    output = [];

    await run('access', 'custom-command-on');
    expect(await readSetting(world.db, 'tuner.custom_command')).toBe(true);
    expect(output.join('\n')).toContain('許可した');
    output = [];
    await run('access', 'status');
    expect(output.join('\n')).toContain('受信コマンドの手入力：許可（管理コマンドで許可）');
    output = [];

    await run('access', 'custom-command-off');
    expect(await readSetting(world.db, 'tuner.custom_command')).toBe(false);
    expect(output.join('\n')).toContain('許可しない設定にした');
  });
});

describe('残している番組の放送画質、全録から外した局の放送画質', () => {
  let channelId: number;
  let seq = 0;
  beforeEach(async () => {
    const [channel] = await world.db
      .insert(channels)
      .values({
        networkId: 32738,
        serviceId: 1040,
        mirakcServiceId: 3273801040,
        name: '日テレ１',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
      })
      .returning({ id: channels.id });
    if (channel === undefined) throw new Error('準備に失敗した');
    channelId = channel.id;
    await world.db.delete(users);
    await world.db.insert(users).values({ login: 'keeper@example.com', displayName: '残す人' });
  });

  async function addProgram(
    status: 'available' | 'copied' | 'detached' | 'overwritten',
    keep: 'pending' | 'copied' | 'missed' | 'failed' | null,
    over: Partial<typeof programMedia.$inferInsert> = {},
  ) {
    const n = ++seq;
    const programId = 800_000_000_000 + n;
    await world.db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id: programId,
        mirakcProgramId: programId,
        channelId,
        eventId: n,
        startAt: new Date(Date.UTC(2026, 10, 6, 10, 0)),
        endAt: new Date(Date.UTC(2026, 10, 6, 11, 0)),
        durationMs: 3_600_000,
        name: `番組${n}`,
      });
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId,
        kind: 'broadcast',
        status,
        mirakcRecorder: 'ch_3273801040',
        mirakcRecordId: 1_790_000_000 + n,
        sizeBytes: 3_000_000_000,
        ...over,
      }),
    );
    if (keep !== null) {
      await world.db.insert(keeps).values({ programId, keepBroadcast: true, broadcastCopy: keep });
    }
    return programId;
  }

  it('keep usage：コピー済み・コピー待ち・残せなかった・失敗を数え、合計の大きさを出す', async () => {
    await addProgram('copied', 'copied', { path: '/x/a.ts' });
    await addProgram('copied', 'copied', { path: '/x/b.ts' });
    await addProgram('available', 'pending');
    await addProgram('overwritten', 'missed');
    await addProgram('available', 'failed');
    await addProgram('copied', null, { path: '/x/c.ts' });
    await run('keep', 'usage');
    const text = output.join('\n');
    expect(text).toContain('コピー済み：2番組（2ファイル）、合計6.0GB');
    expect(text).toContain(
      'コピー待ち・進行中：1番組（うち進行中0）、これからコピーする量の見込み3.0GB',
    );
    expect(text).toContain('上書き済みで残せなかった：1番組');
    expect(text).toContain('コピーに失敗：1番組');
    expect(text).toContain('残すのをやめたコピー：1ファイル、合計3.0GB');
  });

  it('keep delay：残してから放送画質を残し始めるまでの待ちを、設定に書く', async () => {
    await run('keep', 'delay', '--minutes', '10');
    expect(await readSetting(world.db, 'keep_copy.start_delay_minutes')).toBe(10);
    expect(output.join('\n')).toContain('10分待って');
    output = [];
    await run('keep', 'delay', '--minutes', '0');
    expect(await readSetting(world.db, 'keep_copy.start_delay_minutes')).toBe(0);
    expect(output.join('\n')).toContain('すぐ');
  });

  it('keep retry：失敗した番組をコピー待ちに戻す。放送画質がもうなければ「残せなかった」に決め直す', async () => {
    const stillThere = await addProgram('available', 'failed');
    const gone = await addProgram('overwritten', 'failed');
    await run('keep', 'retry');
    const state = async (id: number) =>
      (await world.db.select().from(keeps).where(eq(keeps.programId, id)))[0]?.broadcastCopy;
    expect(await state(stillThere)).toBe('pending');
    expect(await state(gone)).toBe('missed');
    expect(output.join('\n')).toContain('コピー待ちに戻した番組：1番組');
    output = [];
    await run('keep', 'retry');
    expect(output.join('\n')).toContain('コピーに失敗した番組はない');
  });

  it('detached list：全録から外した局の、再生できる放送画質と削除する時期', async () => {
    await run('detached', 'list');
    expect(output.join('\n')).toContain('再生できる放送画質はない');
    output = [];
    const expiresAt = new Date(Date.now() + 36 * 3_600_000);
    await addProgram('detached', null, {
      path: '/x/orphan/a.ts.1',
      dataPath: '/x/orphan/a.json.1',
      detachedAt: new Date(),
      expiresAt,
    });
    await run('detached', 'list');
    const text = output.join('\n');
    expect(text).toMatch(/3273801040\s+日テレ１\s+1\s+3\.0GB/);
  });

  it('detached purge：workerに今すぐ削除を頼む（局を指す／すべて）。キューにつなげなければ失敗', async () => {
    await run('detached', 'purge', '--service', '3273601024');
    await run('detached', 'purge', '--all');
    expect(purgeRequests).toEqual([3273601024, null]);
    expect(output.join('\n')).toContain('取り消せない');
    await expect(
      runCommand(parseAdminArgs(['detached', 'purge', '--all']), {
        db: world.db,
        mirakcADir: join(root, 'a'),
        mirakcBDir: join(root, 'b'),
        print: () => undefined,
      }),
    ).rejects.toThrow('キューにつなげない');
  });
});

describe('notify-test', () => {
  const hook = 'https://discord.com/api/webhooks/1/test-token';
  let sent: { title?: string; description?: string; color?: number }[];

  beforeEach(async () => {
    sent = [];
    await world.db.delete(notifications);
    await writeSetting(world.db, 'notify.discord_webhook_url', hook);
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as { embeds: (typeof sent)[number][] };
        sent.push(...body.embeds);
        return Promise.resolve(new Response(null, { status: 204 }));
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('--kindなしは基本のテスト通知を1件送り、テスト通知として記録する', async () => {
    await run('notify-test');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.title).toBe('テスト通知');
    const rows = await world.db.select().from(notifications);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'test' });
    expect(rows[0]?.sentAt).not.toBeNull();
  });

  it('--kindは本物と同じ文面を、【テスト】の題名と断りつきで送り、テスト通知として記録する', async () => {
    await run('notify-test', '--kind', 'overwrite_risk');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.title).toBe('【テスト】DR（放送画質）の録画がまもなく上書きされます');
    expect(sent[0]?.description).toContain('これは通知のテストです。実際の出来事ではありません。');
    expect(sent[0]?.description).toContain('のDR（放送画質）の録画が、約90分後に上書きされます。');
    const rows = await world.db.select().from(notifications);
    // 本物の種類（overwrite_risk）の行は作らない。判定の「一度出したら出さない」に影響しない
    expect(rows.map((r) => r.kind)).toEqual(['test']);
    expect(rows[0]?.dedupeKey.startsWith('test:overwrite_risk:')).toBe(true);
    expect(rows[0]?.payload).toEqual({ simulatedKind: 'overwrite_risk' });
    expect(output.join('\n')).toContain('本物の通知の判定には影響しない');
  });

  it('Webhookがなければ送らず失敗する', async () => {
    await writeSetting(world.db, 'notify.discord_webhook_url', null);
    await expect(run('notify-test', '--kind', 'signal_errors')).rejects.toThrow(
      'Webhookが設定されていない',
    );
    expect(sent).toHaveLength(0);
  });
});
