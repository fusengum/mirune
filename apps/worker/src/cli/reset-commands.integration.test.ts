import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  captionLines,
  captures,
  channelHealth,
  channels,
  cmAnalyses,
  cmLogos,
  configRevisions,
  ensureTimeshiftRecording,
  exportFiles,
  exportTargets,
  jobs,
  keepOwners,
  keeps,
  notifications,
  programMedia,
  programs,
  qualityRules,
  recordingCaptions,
  recordingTelops,
  recordingTranscripts,
  readSetting,
  recordingEvents,
  recordings,
  reservationRules,
  reservations,
  resetDatabase,
  series,
  seriesRules,
  setupTasks,
  stationLogos,
  captionFonts,
  storages,
  tunerHosts,
  tuners,
  userKeywords,
  users,
  programLikes,
  userSavedSearches,
  recommendationHidden,
  recommendationLogs,
  recommendationSnapshots,
  watchEvents,
  watchStates,
  workers,
  writeSetting,
} from '@mirune/shared/db';
import {
  RESET_TRUNCATE_TABLES,
  DEFAULT_SETUP_STATE,
  builtinEncodeProfiles,
  decideSetupGate,
  defaultSettings,
  resetPlanSchema,
} from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import { type World, startWorld } from '../testing/world';
import { parseAdminArgs } from './args';
import { runCommand } from './commands';
import { CommandExit } from './convert-commands';
import { withRecordings } from '@mirune/shared/testing';

/*
 * 管理コマンドresetの結合テスト：本物のPostgres・Redisに、録画と記録のひととおりの行を置き、一時ディレクトリに
 * 置き場のファイルを作って、一覧・ファイル・DB・Redis・確かめの各段を流す（設計 docs/design/reset.md §5.2）。
 */

const SESSION = '3f2c9a2e-8a6e-4b7e-9a58-0d6c6b7f2a11';
const WEBHOOK = 'https://discord.com/api/webhooks/123456789/abcdefg-hijklmn';
const START = new Date('2026-11-08T01:00:00Z'); // 日本時間2026-11-08 10:00

let world: World;
let root: string;
let counter = 0;
let output: string[];
let servers: Server[] = [];

const dirs = () => ({
  ringRoot: join(root, 'ring'),
  ringStorage: join(root, 'ring', 'server1'),
  archiveRoot: join(root, 'archive'),
  archiveStorage: join(root, 'archive', 'server1'),
  workDir: join(root, 'work'),
  hlsDir: join(root, 'hls'),
  logDir: join(root, 'logs'),
  mirakcADir: join(root, 'mirakc-a'),
  mirakcBDir: join(root, 'mirakc-b'),
  backupDir: join(root, 'backup'),
});

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

async function put(path: string, text = 'x'): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text);
}

/** スパースな大きさのファイル（リング） */
async function sparse(path: string, size: number): Promise<void> {
  await put(path, '');
  await truncate(path, size);
}

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

afterEach(async () => {
  await Promise.all(
    servers.map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => {
            resolve();
          });
        }),
    ),
  );
  servers = [];
});

async function listen(): Promise<string> {
  const server = createServer((_req, res) => {
    res.statusCode = 200;
    res.end('ok');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** 録画と記録のひととおりを置く。利用者は2人 */
async function fixture(): Promise<{ adminId: number }> {
  const { db } = world;
  const d = dirs();
  await db.execute(sql`truncate table users, user_keywords restart identity cascade`);
  await resetDatabase(db);
  await world.redis.flushdb();

  // ファイル
  await sparse(join(d.ringStorage, '3273801040.ts'), 40_000_000);
  await sparse(join(d.ringStorage, '3273801041.ts'), 10_000_000);
  await put(join(d.ringStorage, '3273801040.json'));
  await put(join(d.ringStorage, '3273801040.json.bak.1'));
  await put(join(d.ringStorage, 'memo.txt'), 'メモ');
  await put(join(d.ringStorage, 'orphan', '3273801042.ts.1731000000'), 'orphan');
  await put(join(d.ringStorage, 'orphan', '3273801042.json.1731000000'));
  const arc = join(d.archiveStorage, 'NHK総合', '2026', '11');
  await put(join(arc, '1001-1.ts'), '12345');
  await put(join(arc, '1001-1.jpg'));
  await put(join(arc, '1002-2.ts'), '1234567');
  await put(join(arc, '1003-3-broadcast.ts'), '123456789');
  await put(join(arc, '1009-9.ts.partial'));
  await put(join(d.workDir, '12', 'src.ts'));
  await put(join(d.workDir, 'cuda-cache', 'cache.bin'));
  await put(join(d.hlsDir, SESSION, 'init.mp4'));
  await put(join(d.logDir, 'jobs', 'convert-12.log'));
  for (const dir of [d.mirakcADir, d.mirakcBDir]) {
    await put(join(dir, 'current', 'config.yml'));
    await put(join(dir, 'current', 'ring-plan.tsv'));
    await put(join(dir, 'epg', 'cache.json'));
  }
  await put(join(d.backupDir, 'mirune-20261101-033000.dump'));
  await put(join(d.backupDir, 'mirune-20261102-033000.dump'));

  // DBの行
  const [ring, archive] = await db
    .insert(storages)
    .values([
      { name: 'ring', kind: 'ring', path: d.ringStorage },
      { name: 'archive', kind: 'archive', path: d.archiveStorage },
    ])
    .returning();
  const [onAir, off] = await db
    .insert(channels)
    .values([
      {
        networkId: 32736,
        serviceId: 1024,
        mirakcServiceId: 32736 * 100000 + 1024,
        name: 'NHK総合',
        type: 'GR',
        channel: '27',
        transportGroup: 'GR27',
        timeshiftEnabled: true,
        ringStorageId: ring?.id ?? null,
      },
      {
        networkId: 32738,
        serviceId: 1040,
        mirakcServiceId: 32738 * 100000 + 1040,
        name: '日テレ',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
      },
    ])
    .returning();
  if (ring === undefined || archive === undefined || onAir === undefined || off === undefined) {
    throw new Error('準備に失敗した');
  }
  const [admin, other] = await db
    .insert(users)
    .values([
      { login: 'admin@example.com', displayName: '管理者' },
      { login: 'other@example.com', displayName: 'ほかの人' },
    ])
    .returning();
  if (admin === undefined || other === undefined) throw new Error('準備に失敗した');
  await db.insert(userKeywords).values({ userId: other.id, keyword: 'ニュース' });

  const programRows = [1, 2, 3, 4].map((n) => ({
    id: 3273601024_00000 + n,
    mirakcProgramId: 3273601024_00000 + n,
    channelId: onAir.id,
    eventId: n,
    startAt: new Date(START.getTime() + n * 3_600_000 * -1),
    endAt: new Date(START.getTime() + n * 3_600_000 * -1 + 1_800_000),
    durationMs: 1_800_000,
    name: n === 1 ? 'ニュース7' : n === 3 ? '"引用"と\\と改行\nの番組' : `番組${n}`,
  }));
  await db.insert(programs).overridingSystemValue().values(programRows);
  const [p1, p2, p3, p4] = programRows;
  if (p1 === undefined || p2 === undefined || p3 === undefined || p4 === undefined) {
    throw new Error('準備に失敗した');
  }
  // 録画1回分（初期化で空になる表のひとつ）
  await db.insert(recordings).values({
    programId: p1.id,
    mirakcRecorder: 'ch_3273601024',
    mirakcRecordId: 1001,
  });
  await db.insert(programMedia).values(
    await withRecordings(db, [
      {
        programId: p1.id,
        kind: 'converted',
        status: 'ready',
        quality: 'standard',
        storageId: archive.id,
        path: join(arc, '1001-1.ts'),
        thumbnailPath: join(arc, '1001-1.jpg'),
        sizeBytes: 5,
        mirakcRecorder: 'ch_3273601024',
        mirakcRecordId: 1001,
      },
      {
        programId: p1.id,
        kind: 'broadcast',
        status: 'available',
        mirakcRecorder: 'ch_3273601024',
        mirakcRecordId: 1001,
      },
      {
        programId: p2.id,
        kind: 'converted',
        status: 'ready',
        quality: 'standard',
        storageId: archive.id,
        path: join(arc, '1002-2.ts'),
        sizeBytes: 7,
        mirakcRecorder: 'ch_3273601024',
        mirakcRecordId: 1002,
      },
      {
        programId: p2.id,
        kind: 'broadcast',
        status: 'recording',
        mirakcRecorder: 'ch_3273601024',
        mirakcRecordId: 1002,
      },
      {
        programId: p3.id,
        kind: 'broadcast',
        status: 'copied',
        storageId: archive.id,
        path: join(arc, '1003-3-broadcast.ts'),
        sizeBytes: 9,
        mirakcRecorder: 'ch_3273601024',
        mirakcRecordId: 1003,
      },
      {
        programId: p4.id,
        kind: 'broadcast',
        status: 'detached',
        path: join(d.ringStorage, 'orphan', '3273801042.ts.1731000000'),
        dataPath: join(d.ringStorage, 'orphan', '3273801042.json.1731000000'),
        mirakcRecorder: 'ch_3273801042',
        mirakcRecordId: 1004,
      },
    ]),
  );
  await db.insert(keeps).values([{ programId: p1.id }, { programId: p3.id }]);
  // 録画の書き出し先と、書き出し済みの1本
  const [exportTarget] = await db
    .insert(exportTargets)
    .values({ name: 'NAS', dir: 'nas1' })
    .returning({ id: exportTargets.id });
  const [exportedMedia] = await db
    .select({ id: programMedia.id })
    .from(programMedia)
    .where(sql`${programMedia.programId} = ${p1.id}`)
    .limit(1);
  await db.insert(exportFiles).values({
    targetId: exportTarget!.id,
    mediaId: exportedMedia!.id,
    programId: p1.id,
    state: 'done',
  });
  await db.insert(keepOwners).values([
    { programId: p1.id, userId: admin.id },
    { programId: p3.id, userId: other.id },
  ]);
  // 通常の予約録画（終わった予約）と毎回予約の規則
  await db.insert(reservations).values({
    programId: p4.id,
    channelId: onAir.id,
    mode: 'tuner',
    backend: 'mirakc',
    status: 'finished',
    startAt: p4.startAt,
    endAt: p4.endAt,
  });
  await db.insert(reservationRules).values({ kind: 'keyword', keyword: 'ニュース' });
  await db.insert(watchStates).values({ userId: admin.id, programId: p1.id, positionMs: 1000 });
  await db
    .insert(watchEvents)
    .values({ userId: admin.id, programId: p1.id, entry: 'home', ending: 'partial' });
  await db.insert(recommendationLogs).values({
    userId: admin.id,
    programId: p1.id,
    day: '2026-11-19',
    rank: 1,
    score: 1.5,
    reasonKind: 'genre',
  });
  await db.insert(recommendationSnapshots).values({
    userId: admin.id,
    computedAt: new Date(),
    personal: false,
    items: [],
    frequent: { majors: [], chosenAt: new Date(0).toISOString(), series: [] },
  });
  await db.insert(recommendationHidden).values({
    userId: admin.id,
    unitKey: `program:${p1.id}`,
    showKey: null,
    name: '番組',
    channelName: '局',
  });
  await db.insert(programLikes).values({ userId: admin.id, programId: p1.id });
  await db
    .insert(userSavedSearches)
    .values({ userId: admin.id, name: 'アニメ', query: 'q=アニメ', sortOrder: 0 });
  const [serie] = await db
    .insert(series)
    .values({ key: 'eit:1', name: 'ニュース7', channelId: onAir.id, basis: 'eit_series' })
    .returning();
  if (serie === undefined) throw new Error('準備に失敗した');
  await db.insert(seriesRules).values({ seriesId: serie.id, userId: admin.id });
  await db
    .insert(jobs)
    .values({ kind: 'convert', queue: 'convert', bullmqJobId: 'convert-1', programId: p1.id });
  await db.insert(notifications).values({
    kind: 'convert_failed',
    severity: 'error',
    message: 'ニュース7の変換に失敗',
    dedupeKey: 'k',
  });
  await db
    .insert(channelHealth)
    .values({ channelId: onAir.id, at: START, drops: 1, source: 'extract' });
  await db.insert(recordingEvents).values({ at: START, kind: 'recorder_started' });
  const [host] = await db.insert(tunerHosts).values({ name: 'pc', kind: 'local' }).returning();
  if (host === undefined) throw new Error('準備に失敗した');
  await db.insert(tuners).values([
    { hostId: host.id, name: 't0', band: 'gr', role: 'timeshift' },
    { hostId: host.id, name: 't1', band: 'gr', role: 'reserve' },
  ]);
  await db.insert(workers).values({
    name: 'recording-server',
    roles: ['coordinator'],
    flavor: 'cpu',
    measuredFps: { standard: 120 },
  });
  await db.insert(qualityRules).values({ priority: 1, matchKind: 'keyword', pattern: 'ニュース' });
  await db.insert(configRevisions).values({
    target: 'mirakc_a',
    yaml: 'x',
    hash: 'h',
    applyMode: 'now',
    createdBy: admin.id,
  });
  await db.insert(setupTasks).values({ kind: 'detect-tuners', createdBy: admin.id });
  await db
    .insert(stationLogos)
    .values({ networkId: 32736, logoId: 0, logoType: 5, logoVersion: 1, png: Buffer.from([1]) });
  await db.insert(captionFonts).values({ kind: 'maru', data: Buffer.from([1]) });
  const logoRecording = {
    recordingId: await ensureTimeshiftRecording(db, {
      programId: p1.id,
      recorder: 'ch_3273801040',
      recordId: 1,
      recordedFrom: null,
    }),
  };
  const [cmLogo] = await db
    .insert(cmLogos)
    .values({
      channelId: onAir.id,
      version: 1,
      status: 'draft',
      sourceRecordingId: logoRecording.recordingId,
    })
    .returning({ id: cmLogos.id });
  await db.insert(cmAnalyses).values({
    recordingId: logoRecording.recordingId,
    logoId: cmLogo?.id ?? 0,
    status: 'queued',
    methodVersion: 1,
  });
  // 字幕（取り出しの状態と、字幕の行）
  await db.insert(recordingCaptions).values({
    recordingId: logoRecording.recordingId,
    status: 'done',
    methodVersion: 1,
    lineCount: 1,
  });
  await db
    .insert(captionLines)
    .values({ recordingId: logoRecording.recordingId, startMs: 1000, text: 'こんにちは' });
  // 音声の文字起こし（状態と、音声の行）
  await db.insert(recordingTranscripts).values({
    recordingId: logoRecording.recordingId,
    status: 'done',
    methodVersion: 1,
    lineCount: 1,
  });
  await db.insert(captionLines).values({
    recordingId: logoRecording.recordingId,
    source: 'audio',
    startMs: 2000,
    text: '音声から',
  });
  // テロップの読み取り（状態と、テロップの行）
  await db.insert(recordingTelops).values({
    recordingId: logoRecording.recordingId,
    status: 'done',
    methodVersion: 1,
    lineCount: 1,
  });
  await db.insert(captionLines).values({
    recordingId: logoRecording.recordingId,
    source: 'telop',
    startMs: 3000,
    text: 'テロップ',
  });
  await db.insert(captures).values({
    programId: p1.id,
    lineSec: 10,
    recordSec: 10,
    variant: 'converted',
    fileName: '00000000-0000-4000-8000-000000000001.jpg',
    width: 1920,
    height: 1080,
    sizeBytes: 1000,
    title: 'ニュース7',
    channelName: 'NHK総合',
    programStartAt: START,
  });
  await writeSetting(db, 'notify.discord_webhook_url', WEBHOOK);
  await writeSetting(db, 'backup.keep_daily', 3);
  await writeSetting(db, 'setup.wizard', {
    ...DEFAULT_SETUP_STATE,
    status: 'completed',
    completedAt: '2026-11-07T00:00:00.000Z',
  });

  // Redis
  await world.redis.set(redisKeys.convertDrain, 'x');
  await world.redis.set('mirune:bull:convert:id', '5');
  return { adminId: admin.id };
}

beforeEach(async () => {
  counter += 1;
  root = join(world.base, `reset-${counter}`);
  await mkdir(root, { recursive: true });
  output = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function run(
  argv: string[],
  extra: { webUrl?: string; mirakcAUrl?: string; lockWaitMs?: number } = {},
): Promise<string> {
  const d = dirs();
  output = [];
  await runCommand(parseAdminArgs(argv), {
    db: world.db,
    mirakcADir: d.mirakcADir,
    mirakcBDir: d.mirakcBDir,
    print: (line) => output.push(line),
    reset: {
      paths: {
        ringRoot: d.ringRoot,
        archiveRoot: d.archiveRoot,
        workDir: d.workDir,
        hlsDir: d.hlsDir,
        logDir: d.logDir,
        mirakcADir: d.mirakcADir,
        mirakcBDir: d.mirakcBDir,
        backupDir: d.backupDir,
      },
      // 本番のRedisはMirune専用なのでresetはFLUSHALLを使う。試験のRedisはほかの試験と番号を分けて
      // 共有していることがある（CI）ので、この試験の番号だけを空にする
      redis: {
        flushall: () => world.redis.flushdb(),
        dbsize: world.redis.dbsize.bind(world.redis),
        exists: world.redis.exists.bind(world.redis),
      },
      lockWaitMs: 0,
      ...extra,
    },
  });
  return output.join('\n');
}

const flag = '--yes-delete-all-recordings';

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const name of [...RESET_TRUNCATE_TABLES, 'users', 'user_keywords']) {
    const rows = await world.db.execute<{ n: string }>(
      sql.raw(`select count(*)::text as n from "${name}"`),
    );
    out[name] = Number(rows[0]?.n ?? 0);
  }
  return out;
}

async function exitCode(promise: Promise<unknown>): Promise<number | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof CommandExit) return error.code;
    throw error;
  }
}

const resetLibSh = fileURLToPath(new URL('../../../../deploy/reset/lib.sh', import.meta.url));

describe('reset plan', () => {
  it('JSONの形を、reset.shが使うシェルの関数（deploy/reset/lib.sh）が読める（引用符・バックスラッシュ・全角を含む）', async () => {
    await fixture();
    const raw = await run(['reset', 'plan', '--json']);
    const plan = resetPlanSchema.parse(JSON.parse(raw));
    const file = join(root, 'plan.json');
    await writeFile(file, raw);
    const sh = (script: string) =>
      spawnSync('sh', ['-c', `. "${resetLibSh}"; ${script}`], {
        encoding: 'utf8',
        env: { PATH: '/usr/bin:/bin' },
      });
    expect(sh(`plan_is_valid "${file}"`).status).toBe(0);
    expect(sh(`json_number "${file}" keptPrograms`).stdout.trim()).toBe(String(plan.keptPrograms));
    expect(sh(`json_number "${file}" users`).stdout.trim()).toBe(String(plan.users));
    expect(sh(`json_number "${file}" unmatchedCount`).stdout.trim()).toBe('1');
    expect(sh(`plan_lines "${file}"`).stdout).toBe(`${plan.lines.join('\n')}\n`);
    expect(plan.lines.join('\n')).toContain('"引用"と\\と改行 の番組');
  });

  it('件数、容量、残した番組の名前、設定の有無、置き場の空きを出し、何も変えない', async () => {
    await fixture();
    const before = await counts();
    const plan = resetPlanSchema.parse(JSON.parse(await run(['reset', 'plan', '--json'])));
    expect(plan.programs).toBe(4);
    expect(plan.programsWithRecording).toBe(4);
    expect(plan.ringStations).toBe(2);
    expect(plan.ringBytes).toBe(50_000_000);
    expect(plan.recordingNow).toBe(1);
    expect(plan.convertedFiles).toBe(2);
    expect(plan.convertedBytes).toBe(12);
    expect(plan.keptPrograms).toBe(2);
    expect(plan.keptCopyFiles).toBe(1);
    expect(plan.keptCopyBytes).toBe(9);
    expect(plan.keptMore).toBe(0);
    expect(plan.keptNames).toEqual([
      '2026-11-08 NHK総合\u3000ニュース7',
      expect.stringMatching(/^2026-11-08 NHK総合\u3000"引用"と\\と改行 の番組$/),
    ]);
    expect(plan.timeshiftChannels).toBe(1);
    expect(plan.timeshiftNames).toEqual(['NHK総合']);
    expect(plan.channels).toBe(2);
    expect(plan.tunerHosts).toBe(1);
    expect(plan.tuners).toBe(2);
    expect(plan.storages).toBe(2);
    expect(plan.workers).toBe(1);
    expect(plan.qualityRules).toBe(1);
    expect(plan.webhookConfigured).toBe(true);
    expect(plan.users).toBe(2);
    expect(plan.backups).toBe(2);
    expect(plan.unmatchedCount).toBe(1);
    expect(plan.unmatched[0]?.path).toBe(join(dirs().ringStorage, 'memo.txt'));
    expect(plan.places.map((p) => p.label)).toEqual(['ring', 'archive']);
    expect(plan.places.every((p) => (p.freeBytes ?? 0) > 0)).toBe(true);
    expect(plan.lines.join('\n')).toContain('4件（録画のある番組4件）');
    expect(plan.lines.join('\n')).toContain('DiscordのWebhookあり（削除されます）');

    // 文のほうも同じ内容
    const text = await run(['reset', 'plan']);
    // 空き容量は、2回の呼び出しの間に変わることがあるので伏せて比べる
    const masked = (value: string) => value.replace(/空き[\d.,]+ ?[KMGT]?B/g, '空き');
    expect(masked(text)).toBe(masked(plan.lines.join('\n')));
    expect(await run(['reset', 'plan', '--purge-backups'])).toContain('直前に作成する1本を除いて');

    // 何も変わっていない
    expect(await counts()).toEqual(before);
    expect(await exists(join(dirs().ringStorage, '3273801040.ts'))).toBe(true);
    expect(await world.redis.dbsize()).toBeGreaterThan(0);
  });

  it('空の環境でも一覧を出せる', async () => {
    await fixture();
    await resetDatabase(world.db);
    await rm(root, { recursive: true, force: true });
    const plan = resetPlanSchema.parse(JSON.parse(await run(['reset', 'plan', '--json'])));
    expect(plan.programs).toBe(0);
    expect(plan.ringStations).toBe(0);
    expect(plan.keptPrograms).toBe(0);
    expect(plan.users).toBe(2);
    expect(plan.lines.join('\n')).toContain('録画データはありません');
  });
});

describe('resetの各段', () => {
  it('files：形に合うファイルがすべて消え、memo.txt・cuda-cache・置き場のディレクトリが残る。DBはまだ変わらない', async () => {
    await fixture();
    const d = dirs();
    const before = await counts();
    const code = await exitCode(run(['reset', 'files', flag]));
    // memo.txtが形に合わないので、削除せずに残したことを終了コード4で伝える
    expect(code).toBe(4);
    const text = output.join('\n');
    expect(text).toContain('削除した：');
    expect(text).toContain('memo.txt');

    for (const gone of [
      join(d.ringStorage, '3273801040.ts'),
      join(d.ringStorage, '3273801041.ts'),
      join(d.ringStorage, '3273801040.json'),
      join(d.ringStorage, '3273801040.json.bak.1'),
      join(d.ringStorage, 'orphan'),
      join(d.archiveStorage, 'NHK総合'),
      join(d.workDir, '12'),
      join(d.hlsDir, SESSION),
      join(d.logDir, 'jobs', 'convert-12.log'),
      join(d.mirakcADir, 'current'),
      join(d.mirakcBDir, 'current'),
      join(d.mirakcADir, 'epg', 'cache.json'),
    ]) {
      expect(await exists(gone), gone).toBe(false);
    }
    for (const kept of [
      join(d.ringStorage, 'memo.txt'),
      join(d.workDir, 'cuda-cache', 'cache.bin'),
      d.ringRoot,
      d.ringStorage,
      d.archiveRoot,
      d.archiveStorage,
      d.mirakcADir,
      join(d.mirakcADir, 'epg'),
      join(d.backupDir, 'mirune-20261101-033000.dump'),
      join(d.backupDir, 'mirune-20261102-033000.dump'),
    ]) {
      expect(await exists(kept), kept).toBe(true);
    }
    expect(await counts()).toEqual(before);
  });

  it('db：41表が空、設定とプロファイルは初期値、利用者は2人のまま。ウィザードが出る判定になる', async () => {
    const { adminId } = await fixture();
    const before = await counts();
    expect(before.program_media).toBe(6);
    expect(
      Object.entries(before)
        .filter(
          ([name]) =>
            name !== 'encode_profiles' &&
            name !== 'settings' &&
            name !== 'users' &&
            name !== 'user_keywords',
        )
        .every(([, n]) => n > 0),
    ).toBe(true);

    const text = await run(['reset', 'db', flag]);
    expect(text).toContain('41表を空にし');
    expect(text).toContain('利用者2人は残した');

    const after = await counts();
    for (const name of RESET_TRUNCATE_TABLES) {
      if (name === 'settings') expect(after[name]).toBe(defaultSettings().length);
      else if (name === 'encode_profiles') expect(after[name]).toBe(builtinEncodeProfiles.length);
      else expect(after[name], name).toBe(0);
    }
    expect(after.users).toBe(2);
    expect(after.user_keywords).toBe(1);
    const admin = await world.db.select().from(users).orderBy(users.id);
    expect(admin[0]?.id).toBe(adminId);
    expect(await readSetting(world.db, 'notify.discord_webhook_url')).toBeNull();
    expect(await readSetting(world.db, 'backup.keep_daily')).toBe(7);
    const state = await readSetting(world.db, 'setup.wizard');
    expect(decideSetupGate({ state, hasTimeshiftChannels: false })).toEqual({
      kind: 'setup',
      step: 1,
    });
    // 番号はやり直し（次に入れる行は1から）
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'new', kind: 'local' })
      .returning();
    expect(host?.id).toBe(1);
    // 行は消えたが、ファイルはdbの段では触れない
    expect(await exists(join(dirs().ringStorage, '3273801040.ts'))).toBe(true);
  });

  it('redis：空になる', async () => {
    await fixture();
    expect(await world.redis.dbsize()).toBeGreaterThan(0);
    await run(['reset', 'redis', flag]);
    expect(await world.redis.dbsize()).toBe(0);
  });

  it('files → db → redis → verifyの順に流すと初期の状態になり、もう一度流しても同じ状態（冪等）', async () => {
    await fixture();
    for (let round = 0; round < 2; round += 1) {
      expect(await exitCode(run(['reset', 'files', flag]))).toBe(4);
      await run(['reset', 'db', flag]);
      await run(['reset', 'redis', flag]);
      const text = await run(['reset', 'verify', '--expect-users', '2']);
      expect(text).toContain('○ ウィザードが出る判定：手順1');
      expect(text).toContain('○ 39表が空');
      expect(text).toContain('○ 設定が初期値');
      expect(text).toContain('○ プロファイルが組み込みのみ');
      expect(text).toContain('○ 利用者が残っている');
      expect(text).toContain('○ 録画と記録のファイルが残っていない');
      expect(text).not.toContain('×');
      expect(await world.redis.dbsize()).toBe(0);
    }
  });

  it('verify：初期化の前は × を出して終了コード4。JSONでも同じ判定', async () => {
    await fixture();
    expect(await exitCode(run(['reset', 'verify']))).toBe(4);
    expect(output.join('\n')).toContain('× ウィザードが出る判定');
    expect(output.join('\n')).toContain('× 録画と記録のファイルが残っていない');
    expect(await exitCode(run(['reset', 'verify', '--json']))).toBe(4);
    const json = JSON.parse(output.join('\n')) as { ok: boolean };
    expect(json.ok).toBe(false);
  });

  it('verify：利用者の人数が違えば外れる。変換済みの置き場に残ったファイルは、登録された保存先の外でも見つける', async () => {
    await fixture();
    await exitCode(run(['reset', 'files', flag]));
    await run(['reset', 'db', flag]);
    await put(join(dirs().archiveRoot, 'moved', '9-9.ts'));
    expect(await exitCode(run(['reset', 'verify', '--expect-users', '5']))).toBe(4);
    const text = output.join('\n');
    expect(text).toContain('× 利用者が残っている：2人（期待5人）');
    expect(text).toContain('× 録画と記録のファイルが残っていない：1本残っている');
  });

  it('files --purge-backups：バックアップの置き場も消す。直前に取ったbefore-resetだけ残す', async () => {
    await fixture();
    await put(join(dirs().backupDir, 'mirune-before-reset-20261109-100000.dump'));
    await exitCode(run(['reset', 'files', flag, '--purge-backups']));
    expect(await readdir(dirs().backupDir)).toEqual(['mirune-before-reset-20261109-100000.dump']);
  });
});

describe('動いているものがあるときの拒否（X8）', () => {
  it('webが応えている間は、files・db・redisのどれも何も変えない', async () => {
    await fixture();
    const webUrl = await listen();
    const before = await counts();
    for (const step of ['files', 'db', 'redis']) {
      expect(await exitCode(run(['reset', step, flag], { webUrl }))).toBe(1);
      expect(await world.redis.dbsize()).toBeGreaterThan(0);
    }
    expect(await counts()).toEqual(before);
    expect(await exists(join(dirs().ringStorage, '3273801040.ts'))).toBe(true);
  });

  it('全録（mirakc A）が応えている間も拒む', async () => {
    await fixture();
    const mirakcAUrl = await listen();
    expect(await exitCode(run(['reset', 'files', flag], { mirakcAUrl }))).toBe(1);
    expect(await exists(join(dirs().ringStorage, '3273801040.ts'))).toBe(true);
  });

  it('coordinatorのロックがある（workerが動いている）間も拒む。ロックが消えれば進める', async () => {
    await fixture();
    await world.redis.set(redisKeys.coordinatorLock, 'recording-server', 'EX', 60);
    expect(await exitCode(run(['reset', 'db', flag]))).toBe(1);
    expect(output.join('\n')).toBe('');
    await world.redis.del(redisKeys.coordinatorLock);
    await run(['reset', 'db', flag]);
    expect((await counts()).programs).toBe(0);
  });

  it('workerを強制終了した直後のロック（期限が残っているだけ）は、期限が切れるのを待ってから進める', async () => {
    await fixture();
    await world.redis.set(redisKeys.coordinatorLock, 'recording-server', 'PX', 300);
    const text = await run(['reset', 'db', flag], { lockWaitMs: 10_000 });
    expect(text).toContain('workerのロックが残っています');
    expect((await counts()).programs).toBe(0);
  });

  it('止まっている先（つながらないURL）は、動いていないものとして進める', async () => {
    await fixture();
    const code = await exitCode(
      run(['reset', 'db', flag], {
        webUrl: 'http://127.0.0.1:9',
        mirakcAUrl: 'http://127.0.0.1:9',
      }),
    );
    expect(code).toBeNull();
  });
});
