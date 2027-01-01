import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { channels, programs, series, tunerHosts, tuners, writeSetting } from '@mirune/shared/db';
import { type MirakcProgram, type MirakcService, createMirakcClient } from '@mirune/shared/mirakc';
import { MockMirakc } from '../../testing/mock-mirakc';
import { type World, startWorld } from '../../testing/world';
import { importEpg } from './epg-import';

/*
 * 番組情報の取り込みの結合テスト：全録の局はmirakc Aから、それ以外の局は予約・視聴用のmirakc Bから。
 * 本物のPostgres（testcontainers）と、A・Bそれぞれのモックのmirakc。
 */

const MIN = 60_000;
const NTV1 = 3273801040; // 日テレ１（全録）
const NTV2 = 3273801041; // 日テレ２（サブ。全録していない）
const NHK1 = 3273601024; // NHK総合１（全録していない）
const BS = 400101; // BSの局（Bのチューナーは地デジだけ）

let world: World;
const a = new MockMirakc();
const b = new MockMirakc();
let aUrl: string;
let bUrl: string;

const program = (mirakcServiceId: number, eventId: number, name: string): MirakcProgram => {
  const networkId = Math.floor(mirakcServiceId / 100000);
  const serviceId = mirakcServiceId % 100000;
  return {
    id: networkId * 10 ** 10 + serviceId * 10 ** 5 + eventId,
    eventId,
    serviceId,
    networkId,
    startAt: Date.UTC(2026, 10, 6, 16, 0) + eventId * 30 * MIN,
    duration: 30 * MIN,
    name,
  };
};

const service = (
  id: number,
  remoteControlKeyId?: number,
  logoId?: number | null,
): MirakcService => ({
  id,
  networkId: Math.floor(id / 100000),
  serviceId: id % 100000,
  type: 1,
  ...(remoteControlKeyId === undefined ? {} : { remoteControlKeyId }),
  ...(logoId === undefined ? {} : { logoId }),
});

beforeAll(async () => {
  world = await startWorld();
  aUrl = await a.start();
  bUrl = await b.start();
  const { db } = world;
  await db.insert(channels).values([
    {
      networkId: 32738,
      serviceId: 1041,
      mirakcServiceId: NTV2,
      name: '日テレ２',
      type: 'GR',
      channel: '25',
      transportGroup: 'GR25',
    },
    {
      networkId: 32736,
      serviceId: 1024,
      mirakcServiceId: NHK1,
      name: 'NHK総合１',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
    },
    {
      networkId: 4,
      serviceId: 101,
      mirakcServiceId: BS,
      name: 'NHK BS',
      type: 'BS',
      channel: 'BS15_0',
      transportGroup: 'BSBS15_0',
    },
  ]);
  const [host] = await db
    .insert(tunerHosts)
    .values({ name: 'local', kind: 'local' })
    .returning({ id: tunerHosts.id });
  if (host === undefined) throw new Error('準備に失敗した');
  await db.insert(tuners).values([
    { hostId: host.id, name: 'pt3-t1', band: 'gr', role: 'timeshift', command: 'x' },
    { hostId: host.id, name: 'pt3-t3', band: 'gr', role: 'reserve', command: 'y' },
  ]);
}, 240_000);

afterAll(async () => {
  await a.stop();
  await b.stop();
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  a.reset();
  b.reset();
  await world.db.update(channels).set({ remoteControlKeyId: null, logoId: null });
  a.programs.set(NTV1, [program(NTV1, 1, '日テレの番組')]);
  a.services = [service(NTV1, 4)];
  b.programs.set(NHK1, [program(NHK1, 1, 'NHK の番組')]);
  b.programs.set(NTV2, [program(NTV2, 1, '日テレ２の番組')]);
  b.services = [service(NHK1, 1), service(NTV1, 4), service(NTV2, 4)];
});

const run = (options: { withB?: boolean; bUrl?: string; now?: Date } = {}) =>
  importEpg(
    world.deps({
      ...(options.now === undefined ? {} : { now: () => options.now! }),
      client: createMirakcClient({ baseUrl: aUrl }),
      ...((options.withB ?? true)
        ? { clientB: createMirakcClient({ baseUrl: options.bUrl ?? bUrl, timeoutMs: 2_000 }) }
        : {}),
    }),
    null,
  );
const names = async () =>
  (await world.db.select({ name: programs.name }).from(programs)).map((r) => r.name).sort();

describe('番組情報の取り込み先', () => {
  it('取り込んだ番組には、Miruneが振る番号（連番）と、放送の番号が入る。取り込み直しても変わらない', async () => {
    await run();
    const read = () =>
      world.db
        .select({ id: programs.id, mirakcProgramId: programs.mirakcProgramId })
        .from(programs);
    const rows = await read();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.mirakcProgramId).not.toBeNull();
      // 番組の番号は連番（放送の番号は10^10以上）
      expect(row.id).toBeLessThan(10 ** 10);
      expect(row.mirakcProgramId).not.toBe(row.id);
    }
    await run();
    expect(await read()).toEqual(rows);
  });

  it('全録の局はAから、それ以外の局はBから取り込む。互いの局は読まない', async () => {
    const summary = await run();
    expect(summary).toMatchObject({ fromA: 1, fromB: 2, skippedB: 1, total: 3 });
    expect(a.programsRequested).toEqual([NTV1]);
    // Bのチューナーが受けられない種類（BS）の局は読まない
    expect([...b.programsRequested].sort()).toEqual([NTV2, NHK1].sort());
    expect(await names()).toEqual(['NHK の番組', '日テレ２の番組', '日テレの番組'].sort());
  });

  it('取り込み範囲がtimeshiftなら、Bは読まない', async () => {
    await writeSetting(world.db, 'epg.import_scope', 'timeshift');
    const summary = await run();
    expect(summary).toMatchObject({ fromA: 1, fromB: 0 });
    expect(b.programsRequested).toEqual([]);
    expect(await names()).toEqual(['日テレの番組']);
  });

  it('Bがない（接続先を指定していない）ときは、Aの分だけ取り込む', async () => {
    const summary = await run({ withB: false });
    expect(summary).toMatchObject({ fromA: 1, fromB: 0, skippedB: 3 });
    expect(await names()).toEqual(['日テレの番組']);
  });

  it('Bが応えないときは、Aの分だけ取り込み、失敗にしない（警告を1回だけ出す）', async () => {
    b.apiDown = true;
    const summary = await run();
    expect(summary).toMatchObject({ fromA: 1, fromB: 0 });
    expect(await names()).toEqual(['日テレの番組']);
    expect(b.programsRequested).toEqual([]);
    const warns = world.logs.filter((line) => line.includes('予約・視聴用の受信が応えない'));
    expect(warns).toHaveLength(1);
  });

  it('予約・視聴用のチューナーが0台でBの局が空なら、Aの分だけ取り込み、警告を出さない', async () => {
    b.services = [];
    b.programs.clear();
    await world.db.update(tuners).set({ role: 'timeshift' }).where(eq(tuners.name, 'pt3-t3'));
    try {
      for (let i = 0; i < 2; i += 1) {
        expect(await run()).toMatchObject({ fromA: 1, fromB: 0, skippedB: 3 });
      }
      expect(b.programsRequested).toEqual([]);
      expect(world.logs.filter((line) => line.includes('予約・視聴用の受信'))).toEqual([]);
      expect(world.logs.filter((line) => line.includes('取り込めなかった'))).toEqual([]);
    } finally {
      await world.db.update(tuners).set({ role: 'reserve' }).where(eq(tuners.name, 'pt3-t3'));
    }
  });

  it('Bにつながらないとき（接続できない）も同じ', async () => {
    const summary = await run({ bUrl: 'http://127.0.0.1:9' });
    expect(summary).toMatchObject({ fromA: 1, fromB: 0 });
    expect(await names()).toEqual(['日テレの番組']);
  });

  it('Bにまだ番組情報がない局（404）があっても、ほかの局は取り込む', async () => {
    b.programs.delete(NHK1);
    const summary = await run();
    expect(summary).toMatchObject({ fromA: 1, fromB: 1 });
    expect(await names()).toEqual(['日テレ２の番組', '日テレの番組'].sort());
    expect(world.logs.filter((line) => line.includes('"level":40'))).toEqual([]);
  });

  it('全録を切った局は、あとからBで取り込む。番組のIDは同じなので重複しない', async () => {
    await run();
    await world.db
      .update(channels)
      .set({ timeshiftEnabled: false })
      .where(eq(channels.mirakcServiceId, NTV1));
    a.reset();
    b.programs.set(NTV1, [program(NTV1, 1, '日テレの番組（B）')]);
    await run();
    expect(await names()).toContain('日テレの番組（B）');
    expect(await world.db.select().from(programs)).toHaveLength(3);
  });
});

describe('ネットワーク越しのマシンの番組情報（docs/design/epg-sources.md §2.1）', () => {
  const upstream = new MockMirakc();
  let upstreamUrl: string;
  let hostId: number;

  beforeAll(async () => {
    upstreamUrl = await upstream.start();
  });
  afterAll(async () => {
    await upstream.stop();
  });
  beforeEach(async () => {
    // 前のテストが全録を切った局を、全録に戻す
    await world.db
      .update(channels)
      .set({ timeshiftEnabled: true })
      .where(eq(channels.mirakcServiceId, NTV1));
    upstream.reset();
    upstream.programs.set(BS, [program(BS, 1, 'NHK BSの番組（マシン）')]);
    upstream.programs.set(NHK1, [program(NHK1, 1, 'NHK の番組（マシン）')]);
    const [host] = await world.db
      .insert(tunerHosts)
      .values({ name: 'upstream-test', kind: 'mirakurun', baseUrl: upstreamUrl })
      .returning({ id: tunerHosts.id });
    if (host === undefined) throw new Error('準備に失敗した');
    hostId = host.id;
  });
  afterEach(async () => {
    await world.db.delete(tunerHosts).where(eq(tunerHosts.id, hostId));
  });

  it('マシンが持つ局は、マシンの番組情報から取り込む（Bで受けられない種類の局も）。残りはBから', async () => {
    const summary = await run();
    expect(summary).toMatchObject({ fromA: 1, fromUpstream: 2, fromB: 1, skippedB: 0, total: 4 });
    expect(upstream.allProgramsRequests).toBe(1);
    expect(upstream.programsRequested).toEqual([]);
    expect(b.programsRequested).toEqual([NTV2]);
    expect(await names()).toEqual(
      ['NHK BSの番組（マシン）', 'NHK の番組（マシン）', '日テレ２の番組', '日テレの番組'].sort(),
    );
  });

  it('全録の局は、マシンが持っていてもAから取り込む', async () => {
    upstream.programs.set(NTV1, [program(NTV1, 1, '日テレの番組（マシン）')]);
    await run();
    expect(await names()).toContain('日テレの番組');
    expect(await names()).not.toContain('日テレの番組（マシン）');
  });

  it('マシンが応えないときは、Bから取り込み、失敗にしない（警告を出す）', async () => {
    upstream.apiDown = true;
    const summary = await run();
    expect(summary).toMatchObject({
      fromA: 1,
      fromUpstream: 0,
      fromB: 2,
      skippedB: 1,
      upstreamDown: 1,
    });
    expect(await names()).toEqual(['NHK の番組', '日テレ２の番組', '日テレの番組'].sort());
    const warns = world.logs.filter((line) =>
      line.includes('ネットワーク越しのマシンの番組情報を読めなかった'),
    );
    expect(warns).toHaveLength(1);
  });

  it('マシンから取り込んだ局は、Bの知らせ（局ごとの取り込み）でもBから読まない', async () => {
    await run();
    b.programsRequested = [];
    await importEpg(
      world.deps({
        client: createMirakcClient({ baseUrl: aUrl }),
        clientB: createMirakcClient({ baseUrl: bUrl, timeoutMs: 2_000 }),
      }),
      NHK1,
    );
    expect(b.programsRequested).toEqual([]);
    expect(await names()).toContain('NHK の番組（マシン）');
  });

  describe('Bに渡す番組情報のファイル（docs/design/epg-sources.md §2.2）', () => {
    let stateDir: string;
    beforeEach(() => {
      stateDir = mkdtempSync(join(tmpdir(), 'mirune-epg-feed-'));
      // Bの局の一覧（電波ごと）。BS15_0にNHK BSとそのサブ、GR27にNHK総合、GR25に日テレ２
      b.services = [
        { ...service(BS), channel: { type: 'BS', channel: 'BS15_0' } },
        { ...service(BS + 1), channel: { type: 'BS', channel: 'BS15_0' } },
        { ...service(NHK1, 1), channel: { type: 'GR', channel: '27' } },
        { ...service(NTV2, 4), channel: { type: 'GR', channel: '25' } },
      ];
    });
    afterEach(() => {
      rmSync(stateDir, { recursive: true, force: true });
    });

    const runWithFeed = () =>
      importEpg(
        world.deps({
          client: createMirakcClient({ baseUrl: aUrl }),
          clientB: createMirakcClient({ baseUrl: bUrl, timeoutMs: 2_000 }),
          mirakcBStateDir: stateDir,
          now: () => new Date(Date.UTC(2026, 10, 6, 15, 0)),
        }),
        null,
      );
    const feed = (...parts: string[]) => join(stateDir, 'mirune-epg', ...parts);

    it('マシンが持つ局の電波は写す（今日と明日の分）、番組表をBから取る局の電波は受ける。readyを置く', async () => {
      upstream.programs.delete(NHK1);
      await runWithFeed();
      expect(readdirSync(feed('copy')).sort()).toEqual(['2026-11-07', '2026-11-08']);
      const lines = readFileSync(feed('copy', '2026-11-07', '101-102.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { serviceId: number; events: { eventId: number }[] });
      // 番組のあるNHK BS（101）のみ。サブ（102）は番組がないので出さない（mirakcは今のまま残す）
      expect(new Set(lines.map((s) => s.serviceId))).toEqual(new Set([101]));
      expect(lines.flatMap((s) => s.events.map((e) => e.eventId))).toEqual([1]);
      // NHK総合（GR27）と日テレ２（GR25）は番組表をBから取るので受ける
      expect(readdirSync(feed('collect')).sort()).toEqual(['1024', '1041']);
      // 写す電波には、受信が要らない印を置く（Bの受信コマンドが読む。docs/design/epg-sources.md §2.6）。受ける電波には置かない
      expect(readdirSync(feed('no-receive'))).toEqual(['BS_BS15_0']);
      expect(existsSync(feed('ready'))).toBe(true);
    });

    it('マシンが番組を持たなくなった電波の写しは消す', async () => {
      await runWithFeed();
      expect(readdirSync(feed('copy', '2026-11-07')).sort()).toEqual([
        '101-102.jsonl',
        '1024.jsonl',
      ]);
      // 日テレ２は番組表をBから取るので受ける
      expect(readdirSync(feed('collect'))).toEqual(['1041']);
      expect(readdirSync(feed('no-receive')).sort()).toEqual(['BS_BS15_0', 'GR_27']);
      upstream.programs.delete(BS);
      await runWithFeed();
      expect(readdirSync(feed('copy', '2026-11-07'))).toEqual(['1024.jsonl']);
      // 飛ばす電波に変わっても、印は残す
      expect(readdirSync(feed('no-receive')).sort()).toEqual(['BS_BS15_0', 'GR_27']);
      // 受ける電波に変わったら、印を消す
      upstream.programs.delete(NHK1);
      await runWithFeed();
      expect(readdirSync(feed('collect')).sort()).toEqual(['1024', '1041']);
      expect(readdirSync(feed('no-receive'))).toEqual(['BS_BS15_0']);
    });

    it('Bの局が空になったら、前の写しと印を消し、readyも消す（次のジョブはすべての電波を受ける）', async () => {
      await runWithFeed();
      expect(readdirSync(feed('no-receive'))).not.toEqual([]);
      const services = b.services;
      b.services = [];
      await runWithFeed();
      for (const date of readdirSync(feed('copy'))) {
        expect(readdirSync(feed('copy', date))).toEqual([]);
      }
      expect(readdirSync(feed('collect'))).toEqual([]);
      expect(readdirSync(feed('no-receive'))).toEqual([]);
      expect(existsSync(feed('ready'))).toBe(false);
      expect(world.logs.filter((line) => line.includes('番組情報を書けなかった'))).toEqual([]);
      // Bの局が戻れば、また印とreadyを置く
      b.services = services;
      await runWithFeed();
      expect(readdirSync(feed('no-receive'))).not.toEqual([]);
      expect(existsSync(feed('ready'))).toBe(true);
    });

    it('写しも予約も番組表の取り込みもない電波は飛ばす（ファイルを置かない）', async () => {
      await writeSetting(world.db, 'epg.import_scope', 'timeshift');
      await runWithFeed();
      expect(readdirSync(feed('copy', '2026-11-07'))).toEqual([]);
      expect(readdirSync(feed('collect'))).toEqual([]);
      // 飛ばす電波にも、受信が要らない印を置く
      expect(readdirSync(feed('no-receive')).sort()).toEqual(['BS_BS15_0', 'GR_25', 'GR_27']);
      expect(existsSync(feed('ready'))).toBe(true);
    });
  });

  it('局ごとの取り込み（mirakcのイベント）では、マシンの全局分を読まない', async () => {
    await importEpg(
      world.deps({
        client: createMirakcClient({ baseUrl: aUrl }),
        clientB: createMirakcClient({ baseUrl: bUrl, timeoutMs: 2_000 }),
      }),
      NHK1,
    );
    expect(upstream.allProgramsRequests).toBe(0);
    expect(await names()).toEqual(['NHK の番組']);
  });
});

// 写すのは終わって24時間以内の番組のみなので、試料の時刻に合わせた「今」で取り込む
const SHARED_NOW = new Date(Date.UTC(2026, 10, 6, 16, 0));

describe('イベント共有の番組（docs/design/epg-sources.md §2.5）', () => {
  beforeEach(async () => {
    await world.db
      .update(channels)
      .set({ timeshiftEnabled: true })
      .where(eq(channels.mirakcServiceId, NTV1));
  });

  // 日テレ２（サブ）の番組名のない番組が、日テレ１（本チャンネル）の番組を指す
  const sharedSub = (): MirakcProgram => {
    const base: MirakcProgram = program(NTV2, 1, '');
    delete base.name;
    return { ...base, relatedItems: [{ type: 'shared', serviceId: 1040, eventId: 1 }] };
  };
  const mainId = 32738 * 10 ** 10 + 1040 * 10 ** 5 + 1;
  const subRow = async () =>
    (
      await world.db
        .select()
        .from(programs)
        .where(eq(programs.mirakcProgramId, 32738 * 10 ** 10 + 1041 * 10 ** 5 + 1))
    )[0];

  it('本チャンネルの番組の名前と内容を写し、指している番組の印を付ける。取り込み直しても写したまま', async () => {
    a.programs.set(NTV1, [{ ...program(NTV1, 1, '日テレの番組'), description: '本編の説明' }]);
    b.programs.set(NTV2, [sharedSub()]);
    await run({ now: SHARED_NOW });
    let row = await subRow();
    expect(row).toMatchObject({
      name: '日テレの番組',
      description: '本編の説明',
      sharedWithProgramId: mainId,
      seriesId: null,
    });
    await run({ now: SHARED_NOW });
    row = await subRow();
    expect(row?.name).toBe('日テレの番組');
  });

  it('本チャンネルの番組が変われば写し直す。本チャンネルの番組がまだなければ番組名なしのまま', async () => {
    a.programs.set(NTV1, []);
    b.programs.set(NTV2, [sharedSub()]);
    await run({ now: SHARED_NOW });
    expect((await subRow())?.name).toBe('(番組名なし)');
    a.programs.set(NTV1, [program(NTV1, 1, '新しい番組名')]);
    await run({ now: SHARED_NOW });
    expect((await subRow())?.name).toBe('新しい番組名');
  });
});

describe('番組情報の項目の取り込み', () => {
  // 前のテストが全録を切った局を、全録に戻す（Aから読む局にする）
  beforeEach(async () => {
    await world.db
      .update(channels)
      .set({ timeshiftEnabled: true })
      .where(eq(channels.mirakcServiceId, NTV1));
  });

  const full = (): MirakcProgram => ({
    ...program(NTV1, 2, '詳しい番組'),
    description: '短い説明',
    extended: {
      番組内容: '本編のあらすじ\n二行目',
      出演者: '山田太郎\n佐藤花子',
      制作: '日本テレビ',
      原作: '原作者',
    },
    video: { type: 'mpeg2', resolution: '1080i', streamContent: 1, componentType: 0xb3 },
    genres: [
      { lv1: 7, lv2: 0, un1: 15, un2: 15 },
      { lv1: 6, lv2: 2, un1: 15, un2: 15 },
    ],
    audios: [
      { componentType: 3, isMain: true, samplingRate: 48000, langs: ['jpn'] },
      { componentType: 2, isMain: false, samplingRate: 48000, langs: ['jpn', 'eng'] },
    ],
    series: { id: 77, repeat: 1, pattern: 2, expireAt: -1, episode: 3, lastEpisode: 12, name: '' },
  });

  it('拡張形式・映像・音声・ジャンル（大・中分類のすべて）・シリーズを保存する。拡張は放送の見出しの順', async () => {
    a.programs.set(NTV1, [full()]);
    await run();
    const [row] = await world.db.select().from(programs).where(eq(programs.eventId, 2));
    expect(row?.extended).toEqual([
      { heading: '番組内容', body: '本編のあらすじ\n二行目' },
      { heading: '出演者', body: '山田太郎\n佐藤花子' },
      { heading: '制作', body: '日本テレビ' },
      { heading: '原作', body: '原作者' },
    ]);
    expect(row?.video).toEqual({
      type: 'mpeg2',
      resolution: '1080i',
      streamContent: 1,
      componentType: 0xb3,
    });
    expect(row?.genres).toEqual([
      { lv1: 7, lv2: 0 },
      { lv1: 6, lv2: 2 },
    ]);
    expect(row?.audios).toEqual([
      { componentType: 3, isMain: true, samplingRate: 48000, langs: ['jpn'] },
      { componentType: 2, isMain: false, samplingRate: 48000, langs: ['jpn', 'eng'] },
    ]);
    expect(row?.eitSeries).toMatchObject({ id: 77, episode: 3, lastEpisode: 12 });
    expect(row?.description).toBe('短い説明');
    // 字幕は放送の番組情報にないので、取り込みでは埋めない（不明のまま）
    expect(row?.hasCaption).toBeNull();
  });

  it('シリーズ名が空（放送に名前がない）なら、番組名をシリーズ名にする', async () => {
    a.programs.set(NTV1, [full()]);
    await run();
    const [row] = await world.db.select().from(series);
    expect(row?.name).toBe('詳しい番組');
  });

  it('項目のない番組は、拡張・映像をnull、ジャンル・音声を空にする', async () => {
    await run();
    const [row] = await world.db.select().from(programs).where(eq(programs.eventId, 1));
    expect(row).toMatchObject({ extended: null, video: null, genres: [], audios: [] });
  });

  it('延長などで情報が変わったら、次の取り込みで上書きする（項目が消えたら消す）', async () => {
    a.programs.set(NTV1, [full()]);
    await run();
    a.programs.set(NTV1, [
      { ...program(NTV1, 2, '詳しい番組'), extended: { 出演者: '新しい出演者' } },
    ]);
    await run();
    const [row] = await world.db.select().from(programs).where(eq(programs.eventId, 2));
    expect(row?.extended).toEqual([{ heading: '出演者', body: '新しい出演者' }]);
    expect(row?.video).toBeNull();
    expect(row?.genres).toEqual([]);
  });

  describe('変化のない番組は更新しない', () => {
    const stateOf = async () => {
      const [row] = await world.db.select().from(programs).where(eq(programs.eventId, 2));
      return row;
    };
    // 行を書き直すと変わる（行のバージョン）
    const xminOf = async () =>
      (await world.db.execute(sql`select xmin::text as x from programs where event_id = 2`))[0]?.x;
    it('変化のない取り込みでは行を書かない', async () => {
      a.programs.set(NTV1, [full()]);
      await run();
      const xmin = await xminOf();
      await run();
      expect(await xminOf()).toBe(xmin);
    });

    it('内容が変われば更新する', async () => {
      a.programs.set(NTV1, [full()]);
      await run();
      a.programs.set(NTV1, [{ ...full(), name: '変わった番組名' }]);
      await run();
      expect((await stateOf())?.name).toBe('変わった番組名');
    });
  });

  describe('番組情報から消えた番組', () => {
    const now = new Date(Date.UTC(2026, 10, 6, 16, 0));
    const [p1, p2, p3] = [1, 2, 3].map((n) => program(NTV1, n, `番組${n}`)) as [
      MirakcProgram,
      MirakcProgram,
      MirakcProgram,
    ];
    /** 番組情報から消えた印の付いたイベントの番号 */
    const missing = async () =>
      (await world.db.select().from(programs))
        .filter((row) => row.missingSince !== null)
        .map((row) => row.eventId)
        .sort();
    const importA = async (list: MirakcProgram[], at = now) => {
      a.programs.set(NTV1, list);
      await run({ now: at });
    };

    it('届かなくなった番組に印を付け、また届いたら外す。印の時刻は動かない', async () => {
      await importA([p1, p2, p3]);
      expect(await missing()).toEqual([]);
      await importA([p1, p3]);
      expect(await missing()).toEqual([2]);
      await importA([p1, p3], new Date(now.getTime() + MIN));
      const [row] = await world.db.select().from(programs).where(eq(programs.eventId, 2));
      expect(row?.missingSince).toEqual(now);
      await importA([p1, p2, p3]);
      expect(await missing()).toEqual([]);
    });

    it('届いた番組より先の番組、始まった番組、ほかの局の番組、1つも届かない局の番組には付けない', async () => {
      await importA([p1, p2, p3]);
      await importA([p1, p2]);
      expect(await missing()).toEqual([]);
      await importA([p3], new Date(p2.startAt! + MIN));
      expect(await missing()).toEqual([]);
      await importA([]);
      expect(await missing()).toEqual([]);
    });
  });
});

describe('リモコンのキーの取り込み', () => {
  it('AとBの局の一覧から、リモコンのキーを局の行に写す', async () => {
    await run();
    const rows = await world.db.select().from(channels);
    const key = (id: number) => rows.find((r) => r.mirakcServiceId === id)?.remoteControlKeyId;
    expect(key(NTV1)).toBe(4);
    expect(key(NHK1)).toBe(1);
    expect(key(NTV2)).toBe(4);
    // 一覧にない局（BS）はnullのまま
    expect(key(BS)).toBeNull();
  });

  it('Bが止まっていてもAの局のキーは写す', async () => {
    b.apiDown = true;
    await run();
    const [ntv1] = await world.db.select().from(channels).where(eq(channels.mirakcServiceId, NTV1));
    expect(ntv1?.remoteControlKeyId).toBe(4);
  });
});

describe('局ロゴのIDの取り込み', () => {
  const logoOf = async (id: number) =>
    (await world.db.select().from(channels).where(eq(channels.mirakcServiceId, id)))[0]?.logoId;

  it('AとBの局の一覧から、局ロゴのIDを局の行に写す。NHKの0は0のまま', async () => {
    a.services = [service(NTV1, 4, 17)];
    b.services = [service(NHK1, 1, 0), service(NTV1, 4, 17), service(NTV2, 4, 17)];
    await run();
    expect(await logoOf(NTV1)).toBe(17);
    expect(await logoOf(NTV2)).toBe(17);
    expect(await logoOf(NHK1)).toBe(0);
    // 一覧にない局（BS）はnullのまま
    expect(await logoOf(BS)).toBeNull();
  });

  it('一覧に局ロゴのIDがない（null、項目なし）ときは、すでに入っている値を消さない', async () => {
    await world.db.update(channels).set({ logoId: 5 }).where(eq(channels.mirakcServiceId, NHK1));
    b.services = [service(NHK1, 1, null), service(NTV1, 4), service(NTV2, 4)];
    await run();
    expect(await logoOf(NHK1)).toBe(5);
    expect(await logoOf(NTV2)).toBeNull();
  });

  it('局ロゴのIDが変わったら更新する', async () => {
    await world.db.update(channels).set({ logoId: 5 }).where(eq(channels.mirakcServiceId, NHK1));
    b.services = [service(NHK1, 1, 6), service(NTV1, 4), service(NTV2, 4)];
    await run();
    expect(await logoOf(NHK1)).toBe(6);
  });
});
