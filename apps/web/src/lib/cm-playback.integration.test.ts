import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  cmAnalyses,
  cmLogos,
  createDb,
  programMedia,
  programs,
  recordings,
  runMigrations,
  seed,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { CM_METHOD_VERSION } from '@mirune/shared/domain';
import { type TestService, startTestPostgres, withRecordings } from '@mirune/shared/testing';
import { getAutoSkipCm, loadWatchCmSegments, setAutoSkipCm } from './cm-playback';
import { listCmSkipChannels } from './cm-skip';
import { getProgramCmMark } from './cm-marks';
import { getWatchTarget, loadProgramItems } from './programs';

/* 再生画面に渡すCMの区間と、CMスキップの局の一覧。本物のPostgres */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId: number;
let nhkId: number;
const RECORDER = 'ch_3273801040';
const RECORD_ID = 1_790_100_000;
const MIN = 60_000;
const START = new Date('2026-11-09T21:00:00+09:00');

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  const [channel, nhk] = await db
    .insert(channels)
    .values([
      {
        networkId: 32738,
        serviceId: 1040,
        mirakcServiceId: 32738 * 100000 + 1040,
        name: 'こもれびテレビ',
        type: 'GR',
        channel: '25',
        transportGroup: 'GR25',
        timeshiftEnabled: true,
      },
      {
        networkId: 4,
        serviceId: 101,
        mirakcServiceId: 400101,
        name: 'ほしぞらBS',
        type: 'BS',
        channel: 'BS15_0',
        transportGroup: 'BS15',
        timeshiftEnabled: true,
      },
    ])
    .returning();
  if (channel === undefined || nhk === undefined) throw new Error('準備に失敗した');
  channelId = channel.id;
  nhkId = nhk.id;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

let broadcastId: number;
let convertedId: number;
let recordingId: number;

beforeEach(async () => {
  await writeSetting(db, 'cm.genres', [3, 5, 6, 7]);
  await db.delete(cmLogos);
  await db.delete(programMedia);
  await db.delete(recordings);
  await db.delete(programs);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: 327380104070001,
      mirakcProgramId: 327380104070001,
      channelId,
      eventId: 1,
      startAt: START,
      endAt: new Date(START.getTime() + 30 * MIN),
      durationMs: 30 * MIN,
      name: 'アニメ',
      genres: [{ lv1: 7, lv2: 0 }],
    });
  const [broadcast, converted] = await db
    .insert(programMedia)
    .values(
      await withRecordings(db, [
        {
          programId: 327380104070001,
          kind: 'broadcast',
          status: 'available',
          mirakcRecorder: RECORDER,
          mirakcRecordId: RECORD_ID,
          recordedFrom: START,
          recordedTo: new Date(START.getTime() + 30 * MIN),
          durationMs: 30 * MIN,
          // DRの再生の原点は記録の頭の最初の映像PTS（区間の原点と同じ。ffmpegの0秒より0.4秒あと）
          playOriginPts: 1_036_000,
        },
        {
          programId: 327380104070001,
          kind: 'converted',
          status: 'ready',
          path: '/srv/mirune/archive/main/a.ts',
          mirakcRecorder: RECORDER,
          mirakcRecordId: RECORD_ID,
          recordedFrom: START,
          recordedTo: new Date(START.getTime() + 30 * MIN),
          durationMs: 30 * MIN,
          // 変換済みの再生の原点はffmpegの0秒（format.start_time）。音声はDRと同じなので、DRの音声の頭と同じ時刻
          // （映像は0.567秒遅れて始まるが、0秒は音声の頭）
          playOriginPts: 1_000_000,
        },
      ]),
    )
    .returning({ id: programMedia.id });
  broadcastId = broadcast?.id ?? 0;
  convertedId = converted?.id ?? 0;
  // DRと変換済みを同じ録画に結ぶ（録画の番号は、書く側が付ける）
  const [recording] = await db.select({ id: recordings.id }).from(recordings);
  recordingId = recording?.id ?? 0;
});

async function addLogo(version: number, status: 'active' | 'retired' | 'failed' | 'ready') {
  const [logo] = await db
    .insert(cmLogos)
    .values({
      channelId,
      version,
      status,
      frameWidth: 1440,
      frameHeight: 1080,
      lgd: Buffer.from('x'),
      lgdSha256: '0'.repeat(64),
      error: status === 'failed' ? 'logo_unreadable' : null,
      activatedAt: status === 'active' ? START : null,
    })
    .returning();
  if (logo === undefined) throw new Error('ロゴの行を作れなかった');
  return logo;
}

async function addAnalysis(
  logoId: number,
  status: 'done' | 'skipped' | 'queued',
  segments = [{ startMs: 600_000, endMs: 690_000, label: 'CM' }],
) {
  await db.insert(cmAnalyses).values({
    recordingId,
    logoId,
    status,
    skipReason: status === 'skipped' ? 'logo_absent' : null,
    methodVersion: CM_METHOD_VERSION,
    // 区間の原点はDRの記録の頭の最初の映像PTS（cm-detection.md §4.5の5）
    originPts: 1_036_000,
    segments,
    matchRate: 0.8,
  });
}

describe('再生画面のCMの区間', () => {
  it('実体ごとの再生の原点との差で、DRと変換済みの秒に直す', async () => {
    const logo = await addLogo(1, 'active');
    await addAnalysis(logo.id, 'done');
    const target = await getWatchTarget(db, broadcastId);
    // DRは区間の秒そのまま（原点が同じ）。変換済みは音声の先行分（0.4秒）あと
    expect(target?.cm?.broadcast).toEqual([{ startSec: 600, endSec: 690 }]);
    expect(target?.cm?.converted).toEqual([{ startSec: 600.4, endSec: 690.4 }]);
    // 変換済みから開いても同じ
    expect((await getWatchTarget(db, convertedId))?.cm).toEqual(target?.cm);
  });

  it('変換済みの再生の原点が空のあいだは、差を0として扱う（区間は出し、DRは直したまま）', async () => {
    // ロゴを使い始めたとき確かめの結果を登録した番組は、変換済みの原点が読まれるまで空になる（cm-detection.md §4.6）
    await db
      .update(programMedia)
      .set({ playOriginPts: null })
      .where(eq(programMedia.id, convertedId));
    const logo = await addLogo(1, 'active');
    await addAnalysis(logo.id, 'done');
    const target = await getWatchTarget(db, broadcastId);
    expect(target?.cm?.broadcast).toEqual([{ startSec: 600, endSec: 690 }]);
    // 変換済みは区間の秒そのまま（原点が入った場合より0.4秒早い。番組の頭は欠けない向き）。区間が消えたりはしない
    expect(target?.cm?.converted).toEqual([{ startSec: 600, endSec: 690 }]);
    // 原点が入れば、次に開いたときから直る
    await db
      .update(programMedia)
      .set({ playOriginPts: 1_000_000 })
      .where(eq(programMedia.id, convertedId));
    const fixed = (await getWatchTarget(db, broadcastId))?.cm?.converted[0];
    expect(fixed?.startSec).toBeCloseTo(600.4, 3);
  });

  it('調べていない・調べ中・使わない結果・局がロゴをやめた・録画中は付けない', async () => {
    expect((await getWatchTarget(db, broadcastId))?.cm).toBeNull();
    const logo = await addLogo(1, 'active');
    await addAnalysis(logo.id, 'queued');
    expect((await getWatchTarget(db, broadcastId))?.cm).toBeNull();
    await db.delete(cmAnalyses);
    await addAnalysis(logo.id, 'skipped');
    expect((await getWatchTarget(db, broadcastId))?.cm).toBeNull();
    await db.delete(cmAnalyses);
    await addAnalysis(logo.id, 'done');
    await db.update(cmLogos).set({ status: 'retired' });
    expect((await getWatchTarget(db, broadcastId))?.cm).toBeNull();
    const media = { recordingId, playOriginPts: null };
    expect(
      await loadWatchCmSegments(db, {
        channelId,
        broadcast: { ...media, status: 'recording', durationMs: 30 * MIN },
        converted: null,
      }),
    ).toBeNull();
  });

  it('使用中のロゴでまだ調べていなければ、前のロゴの結果を出す', async () => {
    const old = await addLogo(1, 'retired');
    await addAnalysis(old.id, 'done', [{ startMs: 1_000_000, endMs: 1_060_000, label: 'CM' }]);
    await addLogo(2, 'active');
    const target = await getWatchTarget(db, broadcastId);
    expect(target?.cm?.broadcast).toEqual([{ startSec: 1000, endSec: 1060 }]);
  });
});

describe('「CMを自動でとばす」', () => {
  it('既定はオフで、人ごとに切り替える', async () => {
    const [user] = await db
      .insert(users)
      .values({ login: 'viewer@example.com', displayName: '見本' })
      .returning();
    const id = user?.id ?? 0;
    expect(await getAutoSkipCm(db, id)).toBe(false);
    await setAutoSkipCm(db, id, true);
    expect(await getAutoSkipCm(db, id)).toBe(true);
  });
});

describe('CMスキップの局の一覧', () => {
  it('CMのない局、失敗したロゴ、使用中のロゴの作った日を返す', async () => {
    const failed = await addLogo(1, 'failed');
    let list = await listCmSkipChannels(db);
    const mine = list.find((c) => c.channelId === channelId);
    expect(mine).toMatchObject({
      noCm: false,
      failed: { id: failed.id, error: 'logo_unreadable' },
      active: null,
    });
    expect(list.find((c) => c.channelId === nhkId)?.noCm).toBe(true);
    const active = await addLogo(2, 'active');
    list = await listCmSkipChannels(db);
    expect(list.find((c) => c.channelId === channelId)?.active).toMatchObject({
      id: active.id,
      createdAt: active.createdAt.toISOString(),
    });
  });
});

describe('録画一覧と番組の詳細の「CMスキップ」の印（cm-detection.md §4.18）', () => {
  const PROGRAM = 327380104070001;
  const notRunning = () => Promise.resolve(false);

  it('再生画面に区間が渡る番組だけに出し、録画一覧の行は1回の問い合わせで引く', async () => {
    const logo = await addLogo(1, 'active');
    await addAnalysis(logo.id, 'done');
    const [item] = await loadProgramItems(db, [PROGRAM]);
    expect(item?.media.map((m) => m.cmSkip)).toEqual([true]);
    expect(item?.broadcast.map((b) => b.cmSkip)).toEqual([true]);
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBe('ready');
    expect((await getWatchTarget(db, broadcastId))?.cm).not.toBeNull();
  });

  it('使わない結果・局がロゴをやめた・録画中は出さず、再生画面とも揃う', async () => {
    const logo = await addLogo(1, 'active');
    await addAnalysis(logo.id, 'skipped');
    expect((await loadProgramItems(db, [PROGRAM]))[0]?.media[0]?.cmSkip).toBe(false);
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBeNull();
    await db.delete(cmAnalyses);
    await addAnalysis(logo.id, 'done');
    await db.update(cmLogos).set({ status: 'retired' });
    expect((await loadProgramItems(db, [PROGRAM]))[0]?.media[0]?.cmSkip).toBe(false);
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBeNull();
    expect((await getWatchTarget(db, broadcastId))?.cm).toBeNull();
  });

  it('ロゴのない局には何も出さない', async () => {
    expect((await loadProgramItems(db, [PROGRAM]))[0]?.media[0]?.cmSkip).toBe(false);
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBeNull();
  });

  it('使用中のロゴで順番を待っていれば、キューのジョブが動いているかで分ける', async () => {
    const logo = await addLogo(1, 'active');
    await addAnalysis(logo.id, 'queued');
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBe('waiting');
    const asked: { analysisId: number; attempt: number }[] = [];
    expect(
      await getProgramCmMark(db, PROGRAM, (pending) => {
        asked.push(pending);
        return Promise.resolve(true);
      }),
    ).toBe('detecting');
    expect(asked).toHaveLength(1);
    // キューを見られなければ待ちとして出す
    expect(await getProgramCmMark(db, PROGRAM, () => Promise.reject(new Error('x')))).toBe(
      'waiting',
    );
    // DRが上書きされた番組（変換済みのみ）は、もう調べないので出さない
    await db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(eq(programMedia.id, broadcastId));
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBeNull();
  });

  it('CM解析するジャンルから外した番組の順番待ちは案内しない。調べている途中と区間が渡る番組は出す（cm-detection.md §4.23）', async () => {
    const logo = await addLogo(1, 'active');
    await addAnalysis(logo.id, 'queued');
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBe('waiting');
    // アニメ・特撮を外す
    await writeSetting(db, 'cm.genres', [3, 5, 6]);
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBeNull();
    // 動いているジョブは最後まで解析する
    expect(await getProgramCmMark(db, PROGRAM, () => Promise.resolve(true))).toBe('detecting');
    // 解析し終えた結果は、外したジャンルでも残る
    await db.delete(cmAnalyses);
    await addAnalysis(logo.id, 'done');
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBe('ready');
    expect((await loadProgramItems(db, [PROGRAM]))[0]?.media[0]?.cmSkip).toBe(true);
    // ジャンルのない番組は「その他」と同じに扱う
    await db.delete(cmAnalyses);
    await addAnalysis(logo.id, 'queued');
    await db.update(programs).set({ genres: [] }).where(eq(programs.id, PROGRAM));
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBeNull();
    await writeSetting(db, 'cm.genres', [15]);
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBe('waiting');
  });
});

describe('予約で録ったDRのCMの区間（cm-detection.md §4.27）', () => {
  const PROGRAM = 327380104070001;
  const notRunning = () => Promise.resolve(false);

  /** 全録の実体を、予約で録ったDR（recorded。全録の記録の番号なし）と、その変換済みに置き換える */
  async function reserve(): Promise<{ reservedId: number; reservedRecordingId: number }> {
    await db.delete(cmAnalyses);
    await db.delete(programMedia);
    await db.delete(recordings);
    const [recording] = await db
      .insert(recordings)
      .values({ programId: PROGRAM, origin: 'reservation', reservationId: 1, recordedFrom: START })
      .returning({ id: recordings.id });
    const reservedRecordingId = recording?.id ?? 0;
    const [dr] = await db
      .insert(programMedia)
      .values(
        await withRecordings(db, [
          {
            programId: PROGRAM,
            recordingId: reservedRecordingId,
            kind: 'broadcast',
            status: 'recorded',
            origin: 'reservation',
            reservationId: 1,
            path: '/srv/mirune/archive/main/reserved.ts',
            recordedFrom: START,
            recordedTo: new Date(START.getTime() + 30 * MIN),
            durationMs: 30 * MIN,
            playOriginPts: 1_036_000,
          },
          {
            programId: PROGRAM,
            recordingId: reservedRecordingId,
            kind: 'converted',
            status: 'ready',
            origin: 'reservation',
            reservationId: 1,
            path: '/srv/mirune/archive/main/reserved-conv.ts',
            recordedFrom: START,
            recordedTo: new Date(START.getTime() + 30 * MIN),
            durationMs: 30 * MIN,
            playOriginPts: 1_000_000,
          },
        ]),
      )
      .returning({ id: programMedia.id });
    return { reservedId: dr?.id ?? 0, reservedRecordingId };
  }

  it('記録の番号のない録画の解析も、再生画面に区間が渡り、CMスキップの印が出る', async () => {
    const { reservedId, reservedRecordingId } = await reserve();
    const logo = await addLogo(1, 'active');
    // 予約で録ったDRの解析の行は、全録の記録の番号を持たない（鍵は録画の番号）
    await db.insert(cmAnalyses).values({
      recordingId: reservedRecordingId,
      logoId: logo.id,
      status: 'done',
      methodVersion: CM_METHOD_VERSION,
      originPts: 1_036_000,
      segments: [{ startMs: 600_000, endMs: 690_000, label: 'CM' }],
      matchRate: 0.8,
    });
    const target = await getWatchTarget(db, reservedId);
    expect(target?.cm?.broadcast).toEqual([{ startSec: 600, endSec: 690 }]);
    expect(target?.cm?.converted).toEqual([{ startSec: 600.4, endSec: 690.4 }]);
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBe('ready');
  });

  it('順番を待っている予約で録ったDRは、「CM解析の順番待ち」の案内を出す', async () => {
    const { reservedRecordingId } = await reserve();
    const logo = await addLogo(1, 'active');
    await db.insert(cmAnalyses).values({
      recordingId: reservedRecordingId,
      logoId: logo.id,
      status: 'queued',
      methodVersion: CM_METHOD_VERSION,
    });
    expect(await getProgramCmMark(db, PROGRAM, notRunning)).toBe('waiting');
  });
});
