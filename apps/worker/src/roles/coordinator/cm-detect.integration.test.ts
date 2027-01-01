import { createHash } from 'node:crypto';
import { Job } from 'bullmq';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import {
  channels,
  cmAnalyses,
  cmLogos,
  ensureReservationRecording,
  ensureTimeshiftRecording,
  keeps,
  notifications,
  programMedia,
  programs,
  qualityRules,
  recordings,
  users,
  writeSetting,
} from '@mirune/shared/db';
import { CM_COPY_UNREADABLE_ERROR, CM_METHOD_VERSION } from '@mirune/shared/domain';
import {
  type CmCheck,
  type CmDetectPayload,
  type RegistryPayload,
  cmDetectPayloadSchema,
  cmOriginPayloadSchema,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { type World, startWorld } from '../../testing/world';
import {
  cmDetectPriority,
  enqueueCmDetections,
  enqueueConvertedOrigins,
  handleCmDetectRegistry,
  isCmDetectRegistryPayload,
  onCmSourceKept,
  releaseCmSources,
  sweepCmAnalyses,
} from './cm-detect';
import {
  enqueueBroadcastThumbnails,
  enqueueThumbnailRedo,
  handleThumbnailRegistry,
} from './thumbnail-redo';
import { cmSourceWanted, loadConvertContext } from './convert-jobs';
import { handleCmLogoRegistry } from './cm-logos';

/*
 * 番組ごとの検出の投入と登録（coordinator）の結合テスト：本物のPostgres・Redis。encoderは動かさず、
 * cm-detectキューに積まれたペイロードと、cm_analyses・cm_logos・program_mediaの移り変わりを見る。
 */

let world: World;
const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date('2026-11-10T12:00:00+09:00');
const RECORDER = 'ch_3273801040';
const LGD = Buffer.from('<logo data file ver0.1>mirune');
const SHA = createHash('sha256').update(LGD).digest('hex');

beforeAll(async () => {
  world = await startWorld();
}, 120_000);

afterAll(async () => {
  await world.stop();
});

let sequence = 0;

/** 終わった録画（放送画質の行）を1本作る。開始は日本時間のstartHour時 */
async function addRecording(options: {
  name?: string;
  startHour?: number;
  endedMinutesAgo?: number;
  durationMinutes?: number;
  overwriteInMinutes?: number;
  status?: 'available' | 'recording' | 'overwritten';
  genres?: { lv1: number; lv2: number }[];
}): Promise<{ programId: number; recordId: number; mediaId: number; recordingId: number }> {
  sequence += 1;
  const duration = (options.durationMinutes ?? 30) * MIN;
  const recordedTo =
    options.startHour === undefined
      ? new Date(NOW.getTime() - (options.endedMinutesAgo ?? 60 + sequence) * MIN)
      : new Date(
          new Date(
            `2026-11-10T${String(options.startHour).padStart(2, '0')}:00:00+09:00`,
          ).getTime() + duration,
        );
  const recordedFrom = new Date(recordedTo.getTime() - duration);
  const programId = 327380104090000 + sequence;
  const recordId = Math.floor(recordedFrom.getTime() / 1000);
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: world.channelId,
      eventId: sequence,
      startAt: recordedFrom,
      endAt: recordedTo,
      durationMs: duration,
      name: options.name ?? `番組${sequence}`,
      genres: options.genres ?? [DRAMA],
    });
  // 録画の1回分（突き合わせが作るのと同じ形。docs/design/program-identity.md §4）
  const recordingId = await ensureTimeshiftRecording(world.db, {
    programId,
    recorder: RECORDER,
    recordId,
    recordedFrom,
  });
  const [media] = await world.db
    .insert(programMedia)
    .values({
      programId,
      recordingId,
      kind: 'broadcast',
      status: options.status ?? 'available',
      recordedFrom,
      recordedTo,
      durationMs: duration,
      sizeBytes: 3_600_000_000,
      estimatedOverwriteAt: new Date(NOW.getTime() + (options.overwriteInMinutes ?? 24 * 60) * MIN),
    })
    .returning({ id: programMedia.id });
  return { programId, recordId, mediaId: media?.id ?? 0, recordingId };
}

/** ショッピング・通販（ARIBの大分類0x2・中分類0x4） */
const SHOPPING = { lv1: 0x2, lv2: 0x4 };
/** ドラマ（既定のCM解析するジャンル。ジャンルを指定しない録画はこれ） */
const DRAMA = { lv1: 0x3, lv2: 0x0 };
const NEWS = { lv1: 0x0, lv2: 0x0 };
const SPORTS = { lv1: 0x1, lv2: 0x0 };
const ANIME = { lv1: 0x7, lv2: 0x0 };
const VARIETY = { lv1: 0x5, lv2: 0x0 };
const MOVIE = { lv1: 0x6, lv2: 0x0 };
const MUSIC = { lv1: 0x4, lv2: 0x0 };

/** CM解析するジャンル（設定cm.genres）を書く */
const setGenres = (genres: number[]) => writeSetting(world.db, 'cm.genres', genres);

let logoVersion = 0;
async function addLogo(
  options: { status?: 'active' | 'retired' | 'ready'; width?: number; checks?: CmCheck[] } = {},
) {
  logoVersion += 1;
  const [logo] = await world.db
    .insert(cmLogos)
    .values({
      channelId: world.channelId,
      version: logoVersion,
      status: options.status ?? 'active',
      verdict: 'good',
      frameWidth: options.width ?? 1440,
      frameHeight: 1080,
      lgd: LGD,
      lgdSha256: SHA,
      checks: options.checks ?? [],
      activatedAt: new Date(NOW.getTime() - logoVersion * MIN),
    })
    .returning();
  if (logo === undefined) throw new Error('ロゴの行を作れなかった');
  return logo;
}

const deps = () => world.deps({ now: () => NOW, mirakcABaseUrl: 'http://mirakc-a:40772' });

async function handle(payload: RegistryPayload): Promise<string> {
  if (!isCmDetectRegistryPayload(payload)) throw new Error('CMの位置の登録ではない');
  return handleCmDetectRegistry(deps(), payload);
}

async function queuedJobs(): Promise<{ payload: CmDetectPayload; priority: number }[]> {
  const jobs = await world.queues.cmDetect.getJobs(['waiting', 'prioritized', 'delayed']);
  return jobs
    .map((job) => ({
      payload: cmDetectPayloadSchema.parse(job.data),
      priority: job.opts.priority ?? 0,
    }))
    .sort((a, b) => a.priority - b.priority);
}

const analysesOf = async (recordId: number) =>
  world.db
    .select(getTableColumns(cmAnalyses))
    .from(cmAnalyses)
    .innerJoin(recordings, eq(recordings.id, cmAnalyses.recordingId))
    .where(eq(recordings.mirakcRecordId, recordId));

const segmentsPayload = (
  analysis: { id: number; attempt: number; logoId: number },
  recordId: number,
  over: Partial<Extract<RegistryPayload, { kind: 'register-cm-segments' }>> = {},
): Extract<RegistryPayload, { kind: 'register-cm-segments' }> => ({
  kind: 'register-cm-segments',
  analysisId: analysis.id,
  attempt: analysis.attempt,
  recorder: RECORDER,
  recordId,
  logoId: analysis.logoId,
  outcome: 'done',
  originPts: 1_000_000,
  playOriginPts: 1_036_000,
  matchRate: 0.82,
  segments: [{ startMs: 600_000, endMs: 690_000, label: 'CM' }],
  durationMs: 30 * MIN,
  startedAtMs: NOW.getTime() - 10 * MIN,
  finishedAtMs: NOW.getTime(),
  metrics: {},
  ...over,
});

beforeEach(async () => {
  await world.reset();
  await world.db.delete(cmLogos);
  await world.db.update(channels).set({ keepHoursMask: 16_777_215 });
  await world.queues.cmDetect.obliterate({ force: true });
  await world.queues.cmOrigin.obliterate({ force: true });
  sequence = 0;
  logoVersion = 0;
});

describe('CMの位置を調べる番組を積む', () => {
  it('使用中のロゴのある局の、DRが残る対象の番組を、上書きの近い順に積む', async () => {
    // 残す時間帯を日本時間の1〜3時台にする
    await world.db.update(channels).set({ keepHoursMask: (1 << 1) | (1 << 2) | (1 << 3) });
    // 9時（残す時間帯の外）。残していないので対象外
    const outside = await addRecording({ startHour: 9, overwriteInMinutes: 30 * 60 });
    // 10時（残す時間帯の外）だが、残した番組
    const kept = await addRecording({ startHour: 10, overwriteInMinutes: 20 * 60 });
    await world.db.insert(users).values({ login: 'user@example.com', displayName: '見本' });
    await world.db.insert(keeps).values({ programId: kept.programId });
    const inHours1 = await addRecording({ startHour: 1, overwriteInMinutes: 40 * 60 });
    // 上書きまで10分
    const soonGone = await addRecording({ startHour: 2, overwriteInMinutes: 10 });
    const recording = await addRecording({ startHour: 3, status: 'recording' });
    const logo = await addLogo();

    expect(await enqueueCmDetections(deps())).toBe(2);
    const jobs = await queuedJobs();
    // 残した番組（上書きまで20時間）が先、残す時間帯の番組（40時間）があと
    expect(jobs.map((j) => j.payload.recordId)).toEqual([kept.recordId, inHours1.recordId]);
    expect(jobs[0]?.priority).toBe(cmDetectPriority(NOW.getTime() + 20 * HOUR, NOW.getTime()));
    expect(jobs[0]?.payload).toMatchObject({
      attempt: 0,
      recorder: RECORDER,
      channelId: world.channelId,
      serviceId: 1040,
      mirakcABaseUrl: 'http://mirakc-a:40772',
      expectedSizeBytes: 3_600_000_000,
      expectedDurationMs: 30 * MIN,
      overwriteAtMs: NOW.getTime() + 20 * HOUR,
      logo: { id: logo.id, sha256: SHA, frameWidth: 1440, frameHeight: 1080 },
    });
    expect(jobs[0]?.payload.converted).toBeUndefined();
    const [row] = await analysesOf(kept.recordId);
    expect(row).toMatchObject({
      status: 'queued',
      logoId: logo.id,
      recordingId: kept.recordingId,
    });
    expect(jobs[0]?.payload.analysisId).toBe(row?.id);
    // 対象外・上書きが近い・録画中は積まない
    for (const r of [outside, soonGone, recording])
      expect(await analysesOf(r.recordId)).toEqual([]);

    // 何度呼んでも同じ
    expect(await enqueueCmDetections(deps())).toBe(0);
    expect(await queuedJobs()).toHaveLength(2);
  });

  it('ロゴのない局は探さない。変換済みがあれば、再生の原点を読む場所を添える', async () => {
    const a = await addRecording({});
    expect(await enqueueCmDetections(deps())).toBe(0);
    await addLogo();
    const converted = await world.addConverted({
      recordedFrom: new Date(NOW.getTime() - 2 * HOUR),
    });
    await world.db
      .update(programMedia)
      .set({ recordingId: a.recordingId })
      .where(eq(programMedia.id, converted.mediaId));
    expect(await enqueueCmDetections(deps())).toBe(1);
    const [job] = await queuedJobs();
    expect(job?.payload.converted).toEqual({ mediaId: converted.mediaId, path: converted.path });
  });

  it('通販の番組は積まない（§4.20）', async () => {
    const shopping = await addRecording({ genres: [SHOPPING] });
    const drama = await addRecording({ genres: [{ lv1: 3, lv2: 0 }] });
    await addLogo();
    expect(await enqueueCmDetections(deps())).toBe(1);
    expect((await queuedJobs()).map((j) => j.payload.recordId)).toEqual([drama.recordId]);
    expect(await analysesOf(shopping.recordId)).toEqual([]);
  });
});

describe('CM解析するジャンル（§4.23）', () => {
  it('既定は、ドラマ・アニメ・特撮・バラエティ・映画の4つのみ積む', async () => {
    const wanted = [
      await addRecording({ genres: [DRAMA] }),
      await addRecording({ genres: [ANIME] }),
      await addRecording({ genres: [VARIETY] }),
      await addRecording({ genres: [MOVIE] }),
    ];
    const skipped = [
      await addRecording({ genres: [NEWS] }),
      await addRecording({ genres: [SPORTS] }),
      await addRecording({ genres: [{ lv1: 0x2, lv2: 0x1 }] }),
      await addRecording({ genres: [MUSIC] }),
      await addRecording({ genres: [{ lv1: 0xf, lv2: 0xf }] }),
    ];
    await addLogo();
    expect(await enqueueCmDetections(deps())).toBe(4);
    expect((await queuedJobs()).map((j) => j.payload.recordId).sort()).toEqual(
      wanted.map((r) => r.recordId).sort(),
    );
    for (const r of skipped) expect(await analysesOf(r.recordId)).toEqual([]);
    // 何度呼んでも同じ
    expect(await enqueueCmDetections(deps())).toBe(0);
  });

  it('ジャンルを選び直すと、外したジャンルは積まず、足したジャンルは次から積む', async () => {
    const news = await addRecording({ genres: [NEWS] });
    const drama = await addRecording({ genres: [DRAMA] });
    await addLogo();
    await setGenres([0x0]);
    expect(await enqueueCmDetections(deps())).toBe(1);
    expect((await queuedJobs()).map((j) => j.payload.recordId)).toEqual([news.recordId]);
    expect(await analysesOf(drama.recordId)).toEqual([]);
    await setGenres([0x0, 0x3]);
    expect(await enqueueCmDetections(deps())).toBe(1);
    expect(await analysesOf(drama.recordId)).toHaveLength(1);
  });

  it('複数のジャンルを持つ番組は、どれか1つでも選んでいれば積む', async () => {
    const both = await addRecording({ genres: [NEWS, ANIME] });
    const neither = await addRecording({ genres: [NEWS, SPORTS] });
    await addLogo();
    expect(await enqueueCmDetections(deps())).toBe(1);
    expect((await queuedJobs()).map((j) => j.payload.recordId)).toEqual([both.recordId]);
    expect(await analysesOf(neither.recordId)).toEqual([]);
  });

  it('ジャンルのない番組は「その他」と同じに扱う', async () => {
    const none = await addRecording({ genres: [] });
    await addLogo();
    expect(await enqueueCmDetections(deps())).toBe(0);
    expect(await analysesOf(none.recordId)).toEqual([]);
    await setGenres([0xf]);
    expect(await enqueueCmDetections(deps())).toBe(1);
    expect(await analysesOf(none.recordId)).toHaveLength(1);
  });

  it('通販の番組は、ジャンルをすべて選んでいても積まない', async () => {
    const shopping = await addRecording({ genres: [SHOPPING] });
    const info = await addRecording({ genres: [{ lv1: 0x2, lv2: 0x1 }] });
    await addLogo();
    await setGenres([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 15]);
    expect(await enqueueCmDetections(deps())).toBe(1);
    expect((await queuedJobs()).map((j) => j.payload.recordId)).toEqual([info.recordId]);
    expect(await analysesOf(shopping.recordId)).toEqual([]);
  });

  it('何も選んでいなければ、どの番組も積まない', async () => {
    await addRecording({ genres: [DRAMA] });
    await addLogo();
    await setGenres([]);
    expect(await enqueueCmDetections(deps())).toBe(0);
    expect(await queuedJobs()).toEqual([]);
  });

  it('設定の値が読めなければ（手で書き換えられたとき）既定のジャンルで積む', async () => {
    const news = await addRecording({ genres: [NEWS] });
    const drama = await addRecording({ genres: [DRAMA] });
    await addLogo();
    await world.db.execute(sql`update settings set value = '"bad"'::jsonb where key = 'cm.genres'`);
    expect(await enqueueCmDetections(deps())).toBe(1);
    expect((await queuedJobs()).map((j) => j.payload.recordId)).toEqual([drama.recordId]);
    expect(await analysesOf(news.recordId)).toEqual([]);
  });

  it('外したジャンルの順番待ちは、ジョブを取り下げて行ごと消す。解析し終えた番組の結果は残す', async () => {
    const waiting = await addRecording({ genres: [NEWS] });
    const done = await addRecording({ genres: [NEWS] });
    const running = await addRecording({ genres: [NEWS] });
    const keepGenre = await addRecording({ genres: [DRAMA] });
    await addLogo();
    await setGenres([0x0, 0x3]);
    expect(await enqueueCmDetections(deps())).toBe(4);
    // done：解析し終えた。running：ジョブが動いている
    const [doneRow] = await analysesOf(done.recordId);
    await world.db
      .update(cmAnalyses)
      .set({
        status: 'done',
        originPts: 1_000_000,
        matchRate: 0.82,
        segments: [{ startMs: 600_000, endMs: 690_000, label: 'CM' }],
      })
      .where(eq(cmAnalyses.id, doneRow?.id ?? 0));
    const [runningRow] = await analysesOf(running.recordId);
    const runningJobId = jobIds.cmDetect(runningRow?.id ?? 0, runningRow?.attempt ?? 0);

    // ニュースを外す。runningは、ジョブが動いているものとして扱う
    await setGenres([0x3]);
    const original = Reflect.get<
      Record<string, (this: Job) => ReturnType<Job['getState']>>,
      string
    >(Job.prototype as never, 'getState');
    const stateSpy = vi.spyOn(Job.prototype, 'getState').mockImplementation(function (this: Job) {
      return this.id === runningJobId ? Promise.resolve('active' as const) : original.call(this);
    });
    try {
      await sweepCmAnalyses(deps());
    } finally {
      stateSpy.mockRestore();
    }
    expect(await analysesOf(waiting.recordId)).toEqual([]);
    expect((await queuedJobs()).map((j) => j.payload.recordId).includes(waiting.recordId)).toBe(
      false,
    );
    // 解析し終えた行は結果ごと残る
    expect(await analysesOf(done.recordId)).toMatchObject([
      { status: 'done', matchRate: 0.82, segments: [{ startMs: 600_000, endMs: 690_000 }] },
    ]);
    // 動いているものは結果を待つ（行も残る）
    expect(await analysesOf(running.recordId)).toHaveLength(1);
    // 選んだままのジャンルの待ちは残る
    expect(await analysesOf(keepGenre.recordId)).toHaveLength(1);
    // 積み直さない
    expect(await enqueueCmDetections(deps())).toBe(0);
    expect(await analysesOf(waiting.recordId)).toEqual([]);
  });

  it('外したジャンルの番組は、前の手順で調べた結果があっても調べ直さない', async () => {
    const news = await addRecording({ genres: [NEWS] });
    await addLogo();
    await setGenres([0x0]);
    await enqueueCmDetections(deps());
    const [row] = await analysesOf(news.recordId);
    await world.db
      .update(cmAnalyses)
      .set({ status: 'done', methodVersion: CM_METHOD_VERSION - 1, originPts: 1 })
      .where(eq(cmAnalyses.id, row?.id ?? 0));
    await world.queues.cmDetect.obliterate({ force: true });
    await setGenres([0x3]);
    expect(await enqueueCmDetections(deps(), { force: true })).toBe(0);
    expect(await analysesOf(news.recordId)).toMatchObject([{ status: 'done', originPts: 1 }]);
  });
});

describe('局ごとの「CM解析する」（§4.23）', () => {
  // 局の行は試験の間で作り直さないので、オンに戻す
  afterEach(async () => {
    await world.db.update(channels).set({ cmDetection: true });
  });

  it('オフにした局は積まない。順番待ちはジョブごと行を消し、調べ終えた結果とロゴは残す。オンに戻せば積み直す', async () => {
    const waiting = await addRecording({ genres: [DRAMA] });
    const done = await addRecording({ genres: [DRAMA] });
    await addLogo();
    expect(await enqueueCmDetections(deps())).toBe(2);
    const [doneRow] = await analysesOf(done.recordId);
    await world.db
      .update(cmAnalyses)
      .set({ status: 'done', originPts: 1_000_000, matchRate: 0.82 })
      .where(eq(cmAnalyses.id, doneRow?.id ?? 0));

    await world.db.update(channels).set({ cmDetection: false });
    await sweepCmAnalyses(deps());
    expect(await analysesOf(waiting.recordId)).toEqual([]);
    expect((await queuedJobs()).map((j) => j.payload.recordId)).not.toContain(waiting.recordId);
    expect(await analysesOf(done.recordId)).toMatchObject([{ status: 'done', matchRate: 0.82 }]);
    expect(await world.db.select().from(cmLogos).where(eq(cmLogos.status, 'active'))).toHaveLength(
      1,
    );
    // 積み直さない（forceでも）
    expect(await enqueueCmDetections(deps())).toBe(0);
    expect(await enqueueCmDetections(deps(), { force: true })).toBe(0);
    expect(await analysesOf(waiting.recordId)).toEqual([]);

    await world.db.update(channels).set({ cmDetection: true });
    expect(await enqueueCmDetections(deps())).toBe(1);
    expect(await analysesOf(waiting.recordId)).toHaveLength(1);
  });
});

describe('変換しないルール', () => {
  it('変換しないルールに当たる番組は、CM解析も積まない（decideConversionの対象と同じ）', async () => {
    const skipped = await addRecording({ name: 'ニュース特番', genres: [DRAMA] });
    const normal = await addRecording({ name: 'ドラマ', genres: [DRAMA] });
    await addLogo();
    await world.db
      .insert(qualityRules)
      .values({ priority: 1, matchKind: 'keyword', pattern: 'ニュース特番', skipConvert: true });
    expect(await enqueueCmDetections(deps())).toBe(1);
    expect(await analysesOf(skipped.recordId)).toEqual([]);
    expect(await analysesOf(normal.recordId)).toHaveLength(1);
  });
});

describe('結果の登録', () => {
  it('区間と一致率を登録し、DRと変換済みの再生の原点を埋める。古い番号の結果は捨てる', async () => {
    const a = await addRecording({});
    const logo = await addLogo();
    const converted = await world.addConverted({
      recordedFrom: new Date(NOW.getTime() - 2 * HOUR),
    });
    await world.db
      .update(programMedia)
      .set({ recordingId: a.recordingId })
      .where(eq(programMedia.id, converted.mediaId));
    await enqueueCmDetections(deps());
    const [row] = await analysesOf(a.recordId);
    if (row === undefined) throw new Error('行がない');

    expect(await handle(segmentsPayload({ ...row, attempt: 5 }, a.recordId))).toBe('stale');
    expect(
      await handle(
        segmentsPayload(row, a.recordId, {
          converted: { mediaId: converted.mediaId, playOriginPts: 1_087_051 },
        }),
      ),
    ).toBe('done');
    const [done] = await analysesOf(a.recordId);
    expect(done).toMatchObject({
      status: 'done',
      skipReason: null,
      originPts: 1_000_000,
      segments: [{ startMs: 600_000, endMs: 690_000, label: 'CM' }],
    });
    expect(done?.matchRate).toBeCloseTo(0.82, 5);
    const media = await world.db
      .select({ kind: programMedia.kind, playOriginPts: programMedia.playOriginPts })
      .from(programMedia)
      .where(eq(programMedia.recordingId, a.recordingId));
    expect(media.find((m) => m.kind === 'broadcast')?.playOriginPts).toBe(1_036_000);
    expect(media.find((m) => m.kind === 'converted')?.playOriginPts).toBe(1_087_051);
    // 2回目の同じ結果は登録しない
    expect(await handle(segmentsPayload(row, a.recordId))).toBe('stale');
    expect(logo.id).toBe(row.logoId);
  });

  it('使わない結果は理由つきで残す。大きさが違えば、同じ局の別の大きさのロゴで試す', async () => {
    const a = await addRecording({});
    const sd = await addLogo({ width: 1440 });
    const hd = await addLogo({ width: 1920 });
    await enqueueCmDetections(deps());
    const [first] = await analysesOf(a.recordId);
    if (first === undefined) throw new Error('行がない');
    // 使い始めの新しいロゴ（1440×1080。activatedAtが新しい）から試す
    expect(first.logoId).toBe(sd.id);
    await handle(
      segmentsPayload(first, a.recordId, {
        outcome: 'skipped',
        skipReason: 'size_mismatch',
        matchRate: null,
        segments: [],
      }),
    );
    expect(await enqueueCmDetections(deps())).toBe(1);
    const rows = await analysesOf(a.recordId);
    expect(rows.map((r) => [r.logoId, r.status, r.skipReason])).toEqual(
      expect.arrayContaining([
        [sd.id, 'skipped', 'size_mismatch'],
        [hd.id, 'queued', null],
      ]),
    );
  });
});

describe('待ちの片づけ', () => {
  it('DRが上書きされた番組と、局がロゴをやめた番組の待ちは、ジョブを取り下げてskippedにする', async () => {
    const a = await addRecording({});
    const b = await addRecording({});
    const logo = await addLogo();
    await enqueueCmDetections(deps());
    expect(await queuedJobs()).toHaveLength(2);
    await world.db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(eq(programMedia.recordingId, a.recordingId));
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 1, requeued: 0 });
    expect((await analysesOf(a.recordId))[0]).toMatchObject({
      status: 'skipped',
      skipReason: 'overwritten',
    });
    expect((await queuedJobs()).map((j) => j.payload.recordId)).toEqual([b.recordId]);

    await world.db.update(cmLogos).set({ status: 'retired' }).where(eq(cmLogos.id, logo.id));
    await sweepCmAnalyses(deps());
    expect((await analysesOf(b.recordId))[0]).toMatchObject({
      status: 'skipped',
      skipReason: 'logo_retired',
    });
    expect(await queuedJobs()).toEqual([]);
  });

  it('キューから消えた待ちは積み直し、使用中のロゴのデータをRedisに置き直す', async () => {
    const a = await addRecording({});
    const logo = await addLogo();
    await enqueueCmDetections(deps());
    const [row] = await analysesOf(a.recordId);
    await world.queues.cmDetect.obliterate({ force: true });
    await world.redis.del(redisKeys.cmLogoLgd(logo.id));
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 0, requeued: 1 });
    const job = await world.queues.cmDetect.getJob(jobIds.cmDetect(row?.id ?? 0, 0));
    expect(job?.data.recordId).toBe(a.recordId);
    expect(await world.redis.getBuffer(redisKeys.cmLogoLgd(logo.id))).toEqual(LGD);
  });
});

describe('通販の番組の待ち', () => {
  it('前に積んだ通販の番組の待ちは、ジョブを取り下げて行を消す', async () => {
    const a = await addRecording({});
    const b = await addRecording({});
    await addLogo();
    await enqueueCmDetections(deps());
    await world.db
      .update(programs)
      .set({ genres: [SHOPPING] })
      .where(eq(programs.id, a.programId));
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 0, requeued: 0 });
    expect(await analysesOf(a.recordId)).toEqual([]);
    expect((await queuedJobs()).map((j) => j.payload.recordId)).toEqual([b.recordId]);
    // 積み直さない
    expect(await enqueueCmDetections(deps())).toBe(0);
  });
});

describe('探し直し（cm redetect）', () => {
  it('もう調べた番組も、番号を進めて積み直す', async () => {
    const a = await addRecording({});
    await addLogo();
    await enqueueCmDetections(deps());
    const [row] = await analysesOf(a.recordId);
    if (row === undefined) throw new Error('行がない');
    await handle(segmentsPayload(row, a.recordId));
    await world.queues.cmDetect.obliterate({ force: true });

    expect(
      await handle({ kind: 'request-cm-detect', channelId: world.channelId, force: true }),
    ).toBe('queued:1');
    const [again] = await analysesOf(a.recordId);
    expect(again).toMatchObject({ status: 'queued', attempt: 1, segments: null, matchRate: null });
    const [job] = await queuedJobs();
    expect(job?.payload).toMatchObject({ analysisId: row.id, attempt: 1 });
    // 前の番号の結果は捨てる
    expect(await handle(segmentsPayload(row, a.recordId))).toBe('stale');
  });

  it('前の手順（method_version）で調べ終えた番組は、forceなしでもDRが残れば調べ直す。待ち・実行中・今の手順はそのまま', async () => {
    const done = await addRecording({});
    const failed = await addRecording({});
    const running = await addRecording({});
    const current = await addRecording({});
    const gone = await addRecording({ status: 'overwritten' });
    await addLogo();
    await enqueueCmDetections(deps());
    await world.queues.cmDetect.obliterate({ force: true });
    const rowOf = async (recordId: number) => {
      const [row] = await analysesOf(recordId);
      if (row === undefined) throw new Error('行がない');
      return row;
    };
    await handle(segmentsPayload(await rowOf(done.recordId), done.recordId));
    await handle(
      segmentsPayload(await rowOf(failed.recordId), failed.recordId, {
        outcome: 'failed',
        segments: [],
        matchRate: null,
        originPts: null,
        error: '道具が失敗した',
      }),
    );
    await handle(segmentsPayload(await rowOf(current.recordId), current.recordId));
    await world.db
      .update(cmAnalyses)
      .set({ status: 'running' })
      .where(eq(cmAnalyses.recordingId, running.recordingId));
    // 前の手順で調べたことにする
    await world.db
      .update(cmAnalyses)
      .set({ methodVersion: CM_METHOD_VERSION - 1 })
      .where(
        inArray(cmAnalyses.recordingId, [
          done.recordingId,
          failed.recordingId,
          running.recordingId,
        ]),
      );
    const [goneLogo] = await world.db.select().from(cmLogos);
    await world.db.insert(cmAnalyses).values({
      recordingId: gone.recordingId,
      logoId: goneLogo?.id ?? 0,
      status: 'done',
      methodVersion: CM_METHOD_VERSION - 1,
      originPts: 500_000,
      segments: [{ startMs: 600_000, endMs: 690_000 }],
      matchRate: 0.8,
    });

    expect(await enqueueCmDetections(deps())).toBe(2);
    expect((await queuedJobs()).map((j) => j.payload.recordId).sort()).toEqual(
      [done.recordId, failed.recordId].sort(),
    );
    expect(await rowOf(done.recordId)).toMatchObject({
      status: 'queued',
      attempt: 1,
      methodVersion: CM_METHOD_VERSION,
      originPts: null,
      segments: null,
    });
    expect(await rowOf(failed.recordId)).toMatchObject({ status: 'queued', attempt: 1 });
    expect(await rowOf(running.recordId)).toMatchObject({ status: 'running', attempt: 0 });
    expect(await rowOf(current.recordId)).toMatchObject({ status: 'done', attempt: 0 });
    // DRが消えた番組は前の結果のまま（変換済みの再生で使い続ける）
    expect(await rowOf(gone.recordId)).toMatchObject({
      status: 'done',
      methodVersion: CM_METHOD_VERSION - 1,
    });
    // 調べ直した結果は今の手順のバージョンで入り、もう一度は積まない
    await handle(segmentsPayload(await rowOf(done.recordId), done.recordId));
    expect(await rowOf(done.recordId)).toMatchObject({
      status: 'done',
      methodVersion: CM_METHOD_VERSION,
    });
    await world.queues.cmDetect.obliterate({ force: true });
    expect(await enqueueCmDetections(deps())).toBe(0);
  });
});

describe('合わなくなった疑い', () => {
  it('20分以上の番組で続けて3本が50 %未満なら印を付けて1回知らせ、戻れば外す', async () => {
    const logo = await addLogo();
    const recs = [];
    for (let i = 0; i < 4; i += 1) recs.push(await addRecording({ endedMinutesAgo: 400 - i * 60 }));
    // 短い番組（20分未満）は数えない
    const short = await addRecording({ endedMinutesAgo: 30, durationMinutes: 10 });
    await enqueueCmDetections(deps());
    const register = async (recordId: number, rate: number) => {
      const [row] = await analysesOf(recordId);
      if (row === undefined) throw new Error('行がない');
      await handle(
        segmentsPayload(row, recordId, {
          outcome: rate < 0.5 ? 'skipped' : 'done',
          ...(rate < 0.5 ? { skipReason: 'logo_absent' as const } : {}),
          matchRate: rate,
        }),
      );
    };
    await register(recs[0]?.recordId ?? 0, 0.1);
    await register(recs[1]?.recordId ?? 0, 0.2);
    const mismatch = async () =>
      (await world.db.select().from(cmLogos).where(eq(cmLogos.id, logo.id)))[0]?.mismatchSince ??
      null;
    expect(await mismatch()).toBeNull();
    await register(short.recordId, 0.0);
    expect(await mismatch()).toBeNull();
    await register(recs[2]?.recordId ?? 0, 0.3);
    expect(await mismatch()).toEqual(NOW);
    const sent = await world.db
      .select()
      .from(notifications)
      .where(eq(notifications.kind, 'cm_logo_mismatch'));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.message).toContain(
      '日テレ1の透かしロゴが、登録したロゴと一致していない可能性があります。',
    );
    expect(sent[0]?.message).not.toMatch(/一致率|lgd|logoframe/);

    await register(recs[3]?.recordId ?? 0, 0.84);
    expect(await mismatch()).toBeNull();
  });

  it('通販の番組の一致率は数えない（§4.20）', async () => {
    const logo = await addLogo();
    const recs = [];
    for (let i = 0; i < 3; i += 1) recs.push(await addRecording({ endedMinutesAgo: 400 - i * 60 }));
    await enqueueCmDetections(deps());
    const register = async (recordId: number, rate: number) => {
      const [row] = await analysesOf(recordId);
      if (row === undefined) throw new Error('行がない');
      await handle(
        segmentsPayload(row, recordId, {
          outcome: 'skipped',
          skipReason: 'logo_absent',
          matchRate: rate,
        }),
      );
    };
    await register(recs[0]?.recordId ?? 0, 0.1);
    await register(recs[1]?.recordId ?? 0, 0.0);
    // 前に調べた通販の番組（ロゴを出さない）
    await world.db
      .update(programs)
      .set({ genres: [SHOPPING] })
      .where(eq(programs.id, recs[1]?.programId ?? 0));
    await register(recs[2]?.recordId ?? 0, 0.2);
    const [row] = await world.db.select().from(cmLogos).where(eq(cmLogos.id, logo.id));
    expect(row?.mismatchSince).toBeNull();
  });
});

describe('ロゴを使い始めたとき', () => {
  it('確かめに使った録画の結果を登録し、DRが残る対象の番組をさかのぼって積む', async () => {
    const source = await addRecording({});
    const other = await addRecording({});
    const third = await addRecording({});
    const check = (recordId: number, over: Partial<CmCheck> = {}): CmCheck => ({
      recorder: RECORDER,
      recordId,
      programId: null,
      source: false,
      matchRate: 0.81,
      durationMs: 30 * MIN,
      methodVersion: CM_METHOD_VERSION,
      originPts: 536_000,
      playOriginPts: 536_000,
      segments: [{ startMs: 600_000, endMs: 690_000, label: 'CM', thumbs: ['x.jpg'] }],
      metrics: {},
      ...over,
    });
    const logo = await addLogo({
      checks: [
        check(source.recordId, { source: true }),
        // 安全側の規則に当たる録画（CMが4割超）は、使わない結果として登録する
        check(other.recordId, { segments: [{ startMs: 0, endMs: 1_000_000, thumbs: [] }] }),
      ],
    });
    expect(
      await handleCmLogoRegistry(deps(), {
        kind: 'request-cm-logo',
        logoId: logo.id,
        step: 'publish',
      }),
    ).toBe('published');
    expect(await world.redis.getBuffer(redisKeys.cmLogoLgd(logo.id))).toEqual(LGD);
    expect((await analysesOf(source.recordId))[0]).toMatchObject({
      status: 'done',
      recordingId: source.recordingId,
      methodVersion: CM_METHOD_VERSION,
      originPts: 536_000,
      segments: [{ startMs: 600_000, endMs: 690_000, label: 'CM' }],
    });
    expect((await analysesOf(other.recordId))[0]).toMatchObject({
      status: 'skipped',
      skipReason: 'implausible',
    });
    const [broadcast] = await world.db
      .select({ playOriginPts: programMedia.playOriginPts })
      .from(programMedia)
      .where(
        and(eq(programMedia.kind, 'broadcast'), eq(programMedia.recordingId, source.recordingId)),
      );
    expect(broadcast?.playOriginPts).toBe(536_000);
    // 確かめに使っていない番組だけを積む
    expect((await queuedJobs()).map((j) => j.payload.recordId)).toEqual([third.recordId]);
  });

  it('前の手順の確かめ（バージョンなし＝1。原点がformat.start_time）は、そのバージョンで登録し、すぐ調べ直す', async () => {
    const source = await addRecording({});
    const logo = await addLogo({
      checks: [
        {
          recorder: RECORDER,
          recordId: source.recordId,
          programId: null,
          source: true,
          matchRate: 0.81,
          durationMs: 30 * MIN,
          originPts: 500_000,
          playOriginPts: 536_000,
          segments: [{ startMs: 600_000, endMs: 690_000, label: 'CM', thumbs: [] }],
          metrics: {},
        },
      ],
    });
    await handleCmLogoRegistry(deps(), {
      kind: 'request-cm-logo',
      logoId: logo.id,
      step: 'publish',
    });
    const [row] = await analysesOf(source.recordId);
    expect(row).toMatchObject({
      status: 'queued',
      attempt: 1,
      methodVersion: CM_METHOD_VERSION,
      segments: null,
    });
    expect((await queuedJobs()).map((j) => j.payload)).toEqual([
      expect.objectContaining({ analysisId: row?.id, attempt: 1, recordId: source.recordId }),
    ]);
  });
});

describe('変換済みの再生の原点（§4.6）', () => {
  const originJobs = async () =>
    (await world.queues.cmOrigin.getJobs(['waiting', 'prioritized', 'delayed'])).map((job) =>
      cmOriginPayloadSchema.parse(job.data),
    );

  /** 放送画質の行と同じ記録の変換済みを足す */
  async function addConvertedOf(rec: { recordId: number; recordingId: number }) {
    const converted = await world.addConverted({
      recordedFrom: new Date(NOW.getTime() - 2 * HOUR),
    });
    await world.db
      .update(programMedia)
      .set({ recordingId: rec.recordingId })
      .where(eq(programMedia.id, converted.mediaId));
    return converted;
  }

  it('ロゴを使い始めたとき、確かめの結果を登録した番組の変換済みの原点を読む仕事を積む', async () => {
    const source = await addRecording({});
    const other = await addRecording({});
    const sourceConverted = await addConvertedOf(source);
    const otherConverted = await addConvertedOf(other);
    const check = (recordId: number, over: Partial<CmCheck> = {}): CmCheck => ({
      recorder: RECORDER,
      recordId,
      programId: null,
      source: false,
      matchRate: 0.81,
      durationMs: 30 * MIN,
      originPts: 500_000,
      playOriginPts: 536_000,
      segments: [{ startMs: 600_000, endMs: 690_000, label: 'CM', thumbs: [] }],
      metrics: {},
      ...over,
    });
    const logo = await addLogo({
      checks: [
        check(source.recordId, { source: true }),
        // 使わない結果（CMが4割超）の番組は、区間がないので読まない
        check(other.recordId, { segments: [{ startMs: 0, endMs: 1_000_000, thumbs: [] }] }),
      ],
    });
    await handleCmLogoRegistry(deps(), {
      kind: 'request-cm-logo',
      logoId: logo.id,
      step: 'publish',
    });
    expect(await originJobs()).toEqual([
      { kind: 'converted-origin', mediaId: sourceConverted.mediaId, path: sourceConverted.path },
    ]);
    expect(otherConverted.mediaId).not.toBe(sourceConverted.mediaId);
  });

  describe('サムネイルの取り直し（thumbnails.md §3）', () => {
    const thumbnailJobs = async () =>
      (await originJobs()).filter((job) => job.kind === 'converted-thumbnail');

    it('CM解析が済んだら、その録画の変換済みのサムネイルを、区間つきで取り直す', async () => {
      const a = await addRecording({});
      const b = await addRecording({});
      const converted = await addConvertedOf(a);
      await addConvertedOf(b);
      await addLogo();
      await enqueueCmDetections(deps());
      const [row] = await analysesOf(a.recordId);
      if (row === undefined) throw new Error('行がない');
      expect(await thumbnailJobs()).toEqual([]);
      await handle(segmentsPayload(row, a.recordId));
      expect(await thumbnailJobs()).toEqual([
        {
          kind: 'converted-thumbnail',
          mediaId: converted.mediaId,
          path: converted.path,
          thumbnailPath: converted.thumbnailPath,
          durationMs: 3_600_000,
          // 録画は番組の始まりから（休止明けの頭はない）
          leadMs: 0,
          cm: {
            originPts: 1_000_000,
            segments: [{ startMs: 600_000, endMs: 690_000 }],
          },
        },
      ]);
    });

    it('使わない結果・変換済みがない録画では積まない', async () => {
      const a = await addRecording({});
      const c = await addRecording({});
      await addConvertedOf(a);
      await addLogo();
      await enqueueCmDetections(deps());
      const [rowA] = await analysesOf(a.recordId);
      const [rowC] = await analysesOf(c.recordId);
      if (rowA === undefined || rowC === undefined) throw new Error('行がない');
      await handle(
        segmentsPayload(rowA, a.recordId, { outcome: 'skipped', skipReason: 'logo_absent' }),
      );
      await handle(segmentsPayload(rowC, c.recordId));
      expect(await thumbnailJobs()).toEqual([]);
    });

    it('変換済みが登録されたとき、CM解析が先に済んでいれば積む', async () => {
      const a = await addRecording({});
      const converted = await addConvertedOf(a);
      const logo = await addLogo();
      await world.db.insert(cmAnalyses).values({
        recordingId: a.recordingId,
        logoId: logo.id,
        status: 'done',
        methodVersion: CM_METHOD_VERSION,
        originPts: 1_000_000,
        segments: [{ startMs: 0, endMs: 90_000 }],
      });
      expect(
        await enqueueThumbnailRedo(deps(), { mediaId: converted.mediaId, requireCm: true }),
      ).toBe(1);
      expect((await thumbnailJobs())[0]).toMatchObject({ mediaId: converted.mediaId });
    });

    it('管理コマンドの依頼は、CM解析がなくても積む。絞り込みは局と実体', async () => {
      const a = await addRecording({});
      const b = await addRecording({});
      const ca = await addConvertedOf(a);
      await addConvertedOf(b);
      await addLogo();
      const request = (mediaId: number | null, channelId: number | null = null) =>
        handleThumbnailRegistry(deps(), { kind: 'request-thumbnails', channelId, mediaId });
      expect(await request(ca.mediaId)).toBe('queued:1');
      expect((await thumbnailJobs())[0]).toMatchObject({ mediaId: ca.mediaId, cm: null });
      expect(await request(null, world.channelId)).toBe('queued:2');
      expect(await request(null, world.channelId + 999)).toBe('queued:0');
    });

    it('行にサムネイルがなかったときだけ、取り直した場所を書く', async () => {
      const a = await addRecording({});
      const converted = await addConvertedOf(a);
      const read = async () =>
        (
          await world.db
            .select({ path: programMedia.thumbnailPath })
            .from(programMedia)
            .where(eq(programMedia.id, converted.mediaId))
        )[0]?.path;
      const payload = {
        kind: 'register-thumbnail',
        mediaId: converted.mediaId,
        thumbnailPath: '/new.jpg',
      } as const;
      expect(await handleThumbnailRegistry(deps(), payload)).toBe('unchanged');
      expect(await read()).toBe(converted.thumbnailPath);
      await world.db
        .update(programMedia)
        .set({ thumbnailPath: null })
        .where(eq(programMedia.id, converted.mediaId));
      expect(await handleThumbnailRegistry(deps(), payload)).toBe('registered');
      expect(await read()).toBe('/new.jpg');
    });
  });

  it('読めた原点は、まだ空の変換済みの行にだけ入れる', async () => {
    const a = await addRecording({});
    const converted = await addConvertedOf(a);
    const payload = {
      kind: 'register-cm-origin',
      mediaId: converted.mediaId,
      playOriginPts: 1_087_051,
    } as const;
    expect(await handle(payload)).toBe('registered');
    const read = async () =>
      (
        await world.db
          .select({ pts: programMedia.playOriginPts })
          .from(programMedia)
          .where(eq(programMedia.id, converted.mediaId))
      )[0]?.pts;
    expect(await read()).toBe(1_087_051);
    // 入っている原点は上書きしない
    expect(await handle({ ...payload, playOriginPts: 5 })).toBe('stale');
    expect(await read()).toBe(1_087_051);
    // 放送画質の行には入れない
    const broadcast = await world.db
      .select({ id: programMedia.id })
      .from(programMedia)
      .where(and(eq(programMedia.kind, 'broadcast'), eq(programMedia.recordingId, a.recordingId)));
    expect(await handle({ ...payload, mediaId: broadcast[0]?.id ?? 0 })).toBe('stale');
  });

  it('片づけのたびに、区間が使えて原点が空の変換済みを積み直す。原点が入った行・区間のない行は積まない', async () => {
    const filled = await addRecording({});
    const empty = await addRecording({});
    const skipped = await addRecording({});
    const filledConverted = await addConvertedOf(filled);
    const emptyConverted = await addConvertedOf(empty);
    await addConvertedOf(skipped);
    const logo = await addLogo();
    const analysis = (
      rec: { recordId: number; recordingId: number },
      status: 'done' | 'skipped',
      originPts: number | null,
    ) =>
      world.db.insert(cmAnalyses).values({
        recordingId: rec.recordingId,
        logoId: logo.id,
        status,
        methodVersion: 1,
        originPts,
        segments: [],
      });
    await analysis(filled, 'done', 1);
    await analysis(empty, 'done', 1);
    await analysis(skipped, 'skipped', null);
    await world.db
      .update(programMedia)
      .set({ playOriginPts: 99 })
      .where(eq(programMedia.id, filledConverted.mediaId));

    await sweepCmAnalyses(deps());
    expect((await originJobs()).map((job) => job.mediaId)).toEqual([emptyConverted.mediaId]);
    // 同じ行の仕事は重ならない
    expect(await enqueueConvertedOrigins(deps())).toBe(1);
    expect(await originJobs()).toHaveLength(1);
  });
});

describe('変換が残した録画データとの組み合わせ（cm-detection.md §4.22）', () => {
  /** 同じ記録の変換の行 */
  async function addConverted(
    rec: { programId: number; recordId: number; recordingId: number },
    status: 'queued' | 'encoding' | 'ready' | 'failed',
  ): Promise<number> {
    const [row] = await world.db
      .insert(programMedia)
      .values({
        programId: rec.programId,
        recordingId: rec.recordingId,
        kind: 'converted',
        status,
        quality: 'standard',
        storageId: world.archiveId,
        recordedFrom: new Date(NOW.getTime() - 2 * HOUR),
        recordedTo: new Date(NOW.getTime() - HOUR),
        profileSnapshot: {},
      })
      .returning({ id: programMedia.id });
    return row?.id ?? 0;
  }

  const sourceRecord = (
    recordingId: number,
    recordId: number,
    keptAgoMs: number,
    worker = 'server',
  ) =>
    JSON.stringify({
      worker,
      recordingId,
      recorder: RECORDER,
      recordId,
      sizeBytes: 3_600_000_000,
      startTimeMs: recordId * 1000,
      keptAtMs: NOW.getTime() - keptAgoMs,
    });

  it('同じ記録の変換がまだ終わっていなければ、その変換の行をペイロードに入れる（encoderが変換を待つ）', async () => {
    await addLogo();
    const waiting = await addRecording({});
    const failed = await addRecording({});
    const pending = await addConverted(waiting, 'encoding');
    await addConverted(failed, 'failed');
    await enqueueCmDetections(deps());
    const jobs = await queuedJobs();
    expect(jobs.find((j) => j.payload.recordId === waiting.recordId)?.payload.convertMediaId).toBe(
      pending,
    );
    expect(
      jobs.find((j) => j.payload.recordId === failed.recordId)?.payload.convertMediaId,
    ).toBeUndefined();
  });

  it('録画データが残っている記録は、上書きまで6時間を切った番組の後ろ・ほかの番組の前に並べる', async () => {
    await addLogo();
    const shared = await addRecording({ overwriteInMinutes: 30 * 60 });
    const other = await addRecording({ overwriteInMinutes: 20 * 60 });
    const soon = await addRecording({ overwriteInMinutes: 3 * 60 });
    await world.redis.set(
      redisKeys.cmSource(shared.recordingId),
      sourceRecord(shared.recordingId, shared.recordId, 0),
    );
    await enqueueCmDetections(deps());
    const order = (await queuedJobs()).map((j) => j.payload.recordId);
    expect(order).toEqual([soon.recordId, shared.recordId, other.recordId]);
    expect(cmDetectPriority(NOW.getTime() + 30 * HOUR, NOW.getTime(), true)).toBe(360);
    expect(cmDetectPriority(NOW.getTime() + 3 * HOUR, NOW.getTime(), true)).toBe(180);
  });

  it('変換が録画データを残したら、後に回っていた検出を前に出す', async () => {
    await addLogo();
    const rec = await addRecording({ overwriteInMinutes: 30 * 60 });
    await enqueueCmDetections(deps());
    const [row] = await analysesOf(rec.recordId);
    if (row === undefined) throw new Error('行がない');
    const id = jobIds.cmDetect(row.id, row.attempt);
    // encoderが変換を待って後に回した形
    const job = await world.queues.cmDetect.getJob(id);
    if (job === undefined) throw new Error('ジョブがない');
    const data = job.data;
    await job.remove();
    await world.queues.cmDetect.add('cm-detect', data, {
      jobId: id,
      delay: 5 * MIN,
      priority: 1800,
    });
    expect(await (await world.queues.cmDetect.getJob(id))?.getState()).toBe('delayed');
    expect(
      await onCmSourceKept(deps(), {
        recordingId: rec.recordingId,
        recorder: RECORDER,
        recordId: rec.recordId,
      }),
    ).toBe(1);
    const moved = await world.queues.cmDetect.getJob(id);
    expect(await moved?.getState()).toBe('prioritized');
    expect(moved?.priority).toBe(360);
  });

  it('待っている検出のない記録の録画データは、要らないとして記録を消す（残してすぐのものは残す）', async () => {
    await addLogo();
    const wanted = await addRecording({});
    await enqueueCmDetections(deps());
    await world.redis.set(
      redisKeys.cmSource(wanted.recordingId),
      sourceRecord(wanted.recordingId, wanted.recordId, HOUR),
    );
    await world.redis.set(redisKeys.cmSource(911), sourceRecord(911, 111, HOUR));
    await world.redis.set(redisKeys.cmSource(912), sourceRecord(912, 112, MIN));
    await world.redis.set(redisKeys.cmSource(913), 'broken');
    expect(await releaseCmSources(deps())).toBe(1);
    expect(await world.redis.exists(redisKeys.cmSource(wanted.recordingId))).toBe(1);
    expect(await world.redis.exists(redisKeys.cmSource(911))).toBe(0);
    expect(await world.redis.exists(redisKeys.cmSource(912))).toBe(1);
    expect(await world.redis.exists(redisKeys.cmSource(913))).toBe(0);
    // 調べ終われば要らない
    await world.db.update(cmAnalyses).set({ status: 'done' });
    expect(await releaseCmSources(deps())).toBe(1);
    expect(await world.redis.exists(redisKeys.cmSource(wanted.recordingId))).toBe(0);
  });

  it('変換に、局に使用中のロゴがあって通販でない番組だけ、録画データを残すよう頼む', async () => {
    const plain = await addRecording({});
    const shopping = await addRecording({ genres: [SHOPPING] });
    const plainConvert = await addConverted(plain, 'queued');
    const shoppingConvert = await addConverted(shopping, 'queued');
    const ctx = async (id: number) => {
      const loaded = await loadConvertContext(deps(), id);
      if (loaded === null) throw new Error('変換の行がない');
      return loaded;
    };
    // ロゴがまだない
    expect(await cmSourceWanted(deps(), await ctx(plainConvert))).toBeUndefined();
    await addLogo();
    expect(await cmSourceWanted(deps(), await ctx(plainConvert))).toEqual({ minFreePercent: 5 });
    expect(await cmSourceWanted(deps(), await ctx(shoppingConvert))).toBeUndefined();
  });

  it('オフにした局の変換は、録画データを残さない', async () => {
    const drama = await addRecording({ genres: [DRAMA] });
    const convert = await addConverted(drama, 'queued');
    await addLogo();
    const ctx = async () => {
      const loaded = await loadConvertContext(deps(), convert);
      if (loaded === null) throw new Error('変換の行がない');
      return loaded;
    };
    expect(await cmSourceWanted(deps(), await ctx())).toEqual({ minFreePercent: 5 });
    await world.db.update(channels).set({ cmDetection: false });
    try {
      expect(await cmSourceWanted(deps(), await ctx())).toBeUndefined();
    } finally {
      await world.db.update(channels).set({ cmDetection: true });
    }
  });

  it('外したジャンルの番組の録画データは、変換が残さない', async () => {
    const news = await addRecording({ genres: [NEWS] });
    const drama = await addRecording({ genres: [DRAMA] });
    const none = await addRecording({ genres: [] });
    const newsConvert = await addConverted(news, 'queued');
    const dramaConvert = await addConverted(drama, 'queued');
    const noneConvert = await addConverted(none, 'queued');
    await addLogo();
    const ctx = async (id: number) => {
      const loaded = await loadConvertContext(deps(), id);
      if (loaded === null) throw new Error('変換の行がない');
      return loaded;
    };
    expect(await cmSourceWanted(deps(), await ctx(dramaConvert))).toEqual({ minFreePercent: 5 });
    expect(await cmSourceWanted(deps(), await ctx(newsConvert))).toBeUndefined();
    expect(await cmSourceWanted(deps(), await ctx(noneConvert))).toBeUndefined();
    await setGenres([0x0, 0xf]);
    expect(await cmSourceWanted(deps(), await ctx(newsConvert))).toEqual({ minFreePercent: 5 });
    expect(await cmSourceWanted(deps(), await ctx(noneConvert))).toEqual({ minFreePercent: 5 });
    expect(await cmSourceWanted(deps(), await ctx(dramaConvert))).toBeUndefined();
  });

  it('外したジャンルの待ちが消えれば、その番組の残した録画データも要らなくなる', async () => {
    const news = await addRecording({ genres: [NEWS] });
    await addLogo();
    await setGenres([0x0]);
    await enqueueCmDetections(deps());
    await world.redis.set(
      redisKeys.cmSource(news.recordingId),
      sourceRecord(news.recordingId, news.recordId, HOUR),
    );
    expect(await releaseCmSources(deps())).toBe(0);
    await setGenres([0x3]);
    await sweepCmAnalyses(deps());
    expect(await releaseCmSources(deps())).toBe(1);
    expect(await world.redis.exists(redisKeys.cmSource(news.recordingId))).toBe(0);
  });
});

describe('全録から外した局の録画（cm-detection.md §4.24）', () => {
  /** 録画を、全録から外した局のリングに残っているもの（detached）にする。上書きの見込みは古いまま（使わない） */
  async function detach(
    recording: { mediaId: number },
    options: { expiresInMinutes: number },
  ): Promise<{ tsFile: string; dataFile: string }> {
    const files = {
      tsFile: `/srv/mirune/ring/server1/orphan/3273801040.ts.${recording.mediaId}`,
      dataFile: `/srv/mirune/ring/server1/orphan/3273801040.json.${recording.mediaId}`,
    };
    await world.db
      .update(programMedia)
      .set({
        status: 'detached',
        path: files.tsFile,
        dataPath: files.dataFile,
        storageId: world.ringId,
        detachedAt: new Date(NOW.getTime() - HOUR),
        expiresAt: new Date(NOW.getTime() + options.expiresInMinutes * MIN),
        estimatedOverwriteAt: new Date(NOW.getTime() - 5 * HOUR),
      })
      .where(eq(programMedia.id, recording.mediaId));
    return files;
  }

  it('削除する時期に余裕のある録画を、リングのファイルを添えて、時期の近い順に積む。時期が近すぎるものは積まない', async () => {
    const far = await addRecording({});
    const near = await addRecording({});
    const tooNear = await addRecording({});
    await detach(far, { expiresInMinutes: 40 * 60 });
    const nearFiles = await detach(near, { expiresInMinutes: 20 * 60 });
    await detach(tooNear, { expiresInMinutes: 10 });
    await addLogo();

    expect(await enqueueCmDetections(deps())).toBe(2);
    const jobs = await queuedJobs();
    expect(jobs.map((j) => j.payload.recordId)).toEqual([near.recordId, far.recordId]);
    expect(jobs[0]?.payload).toMatchObject({
      ring: nearFiles,
      overwriteAtMs: NOW.getTime() + 20 * HOUR,
    });
    expect(jobs[0]?.priority).toBe(cmDetectPriority(NOW.getTime() + 20 * HOUR, NOW.getTime()));
    expect(await analysesOf(tooNear.recordId)).toEqual([]);
  });

  it('全録中の記録のペイロードにはringがない', async () => {
    const a = await addRecording({});
    await addLogo();
    await enqueueCmDetections(deps());
    const job = (await queuedJobs()).find((j) => j.payload.recordId === a.recordId);
    expect(job?.payload.ring).toBeUndefined();
  });

  it('待ちの片づけは、外した局の録画を取り下げない（上書きの見込みが古くても）。削除されて上書き済みになったら取り下げる', async () => {
    const a = await addRecording({});
    await addLogo();
    await enqueueCmDetections(deps());
    await detach(a, { expiresInMinutes: 20 * 60 });
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 0, requeued: 0 });
    expect((await analysesOf(a.recordId))[0]?.status).toBe('queued');
    expect(await queuedJobs()).toHaveLength(1);

    await world.db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(eq(programMedia.id, a.mediaId));
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 1, requeued: 0 });
    expect((await analysesOf(a.recordId))[0]).toMatchObject({
      status: 'skipped',
      skipReason: 'overwritten',
    });
  });

  it('削除する時期が迫った待ちは取り下げる', async () => {
    const a = await addRecording({});
    await addLogo();
    await enqueueCmDetections(deps());
    await detach(a, { expiresInMinutes: 10 });
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 1, requeued: 0 });
  });

  it('外す前に「上書きされた」と取り下げた行は、リングを元に調べ直す。リングを読んで記録がなかった行は繰り返さない', async () => {
    const a = await addRecording({});
    const b = await addRecording({});
    await addLogo();
    await enqueueCmDetections(deps());
    await world.queues.cmDetect.obliterate({ force: true });
    await world.db
      .update(cmAnalyses)
      .set({ status: 'skipped', skipReason: 'overwritten', finishedAt: NOW })
      .where(eq(cmAnalyses.recordingId, a.recordingId));
    await world.db
      .update(cmAnalyses)
      .set({
        status: 'skipped',
        skipReason: 'overwritten',
        error: '全録から外した局のリングに記録がない',
        finishedAt: NOW,
      })
      .where(eq(cmAnalyses.recordingId, b.recordingId));
    await detach(a, { expiresInMinutes: 20 * 60 });
    await detach(b, { expiresInMinutes: 20 * 60 });

    expect(await enqueueCmDetections(deps())).toBe(1);
    expect((await queuedJobs()).map((j) => j.payload.recordId)).toEqual([a.recordId]);
    expect((await analysesOf(a.recordId))[0]).toMatchObject({ status: 'queued', attempt: 1 });
    expect((await analysesOf(b.recordId))[0]?.status).toBe('skipped');
  });
});

describe('「残す」でコピーした放送画質（cm-detection.md §4.26）', () => {
  /** 録画を、「残す」でコピーしたもの（copied）にする。上書きの見込みは古いまま（使わない） */
  async function copy(recording: { mediaId: number }, options: { sizeBytes?: number } = {}) {
    const path = `/srv/mirune/archive/server1/broadcast/${recording.mediaId}.ts`;
    await world.db
      .update(programMedia)
      .set({
        status: 'copied',
        path,
        dataPath: null,
        storageId: world.archiveId,
        sizeBytes: options.sizeBytes ?? 3_000_000_000,
        expiresAt: new Date(NOW.getTime() + 30 * 24 * HOUR),
        estimatedOverwriteAt: new Date(NOW.getTime() - 5 * HOUR),
      })
      .where(eq(programMedia.id, recording.mediaId));
    return path;
  }

  it('コピーのファイルをペイロードに添える。上書きの見込みが古くても積み、全録中の記録にはarchiveがない', async () => {
    const copied = await addRecording({});
    const live = await addRecording({});
    const path = await copy(copied, { sizeBytes: 3_000_000_000 });
    await addLogo();

    expect(await enqueueCmDetections(deps())).toBe(2);
    const jobs = await queuedJobs();
    const copiedJob = jobs.find((j) => j.payload.recordId === copied.recordId);
    expect(copiedJob?.payload).toMatchObject({
      archive: { path },
      expectedSizeBytes: 3_000_000_000,
      overwriteAtMs: null,
    });
    expect(jobs.find((j) => j.payload.recordId === live.recordId)?.payload.archive).toBeUndefined();
  });

  it('待ちの片づけは、コピーのある録画を取り下げない（上書きの見込みが古くても）。コピーが消えたら取り下げる', async () => {
    const a = await addRecording({});
    await addLogo();
    await enqueueCmDetections(deps());
    await copy(a);
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 0, requeued: 0 });
    expect((await analysesOf(a.recordId))[0]?.status).toBe('queued');

    await world.db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(eq(programMedia.id, a.mediaId));
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 1, requeued: 0 });
  });

  it('「上書きされた」で終えた行は、コピーのファイルを元に調べ直す。コピーも読めなかった行は繰り返さない', async () => {
    const a = await addRecording({});
    const b = await addRecording({});
    const c = await addRecording({});
    await addLogo();
    await enqueueCmDetections(deps());
    await world.queues.cmDetect.obliterate({ force: true });
    const skip = (rec: { recordingId: number }, error: string | null) =>
      world.db
        .update(cmAnalyses)
        .set({ status: 'skipped', skipReason: 'overwritten', error, finishedAt: NOW })
        .where(eq(cmAnalyses.recordingId, rec.recordingId));
    await skip(a, '記録が上書きされていた');
    await skip(b, CM_COPY_UNREADABLE_ERROR);
    await skip(c, '記録が上書きされていた');
    await copy(a);
    await copy(b);
    // cはコピーがない（全録中のまま）

    expect(await enqueueCmDetections(deps())).toBe(1);
    const jobs = await queuedJobs();
    expect(jobs.map((j) => j.payload.recordId)).toEqual([a.recordId]);
    expect(jobs[0]?.payload.archive).toBeDefined();
    expect((await analysesOf(a.recordId))[0]).toMatchObject({
      status: 'queued',
      attempt: 1,
      error: null,
    });
    expect((await analysesOf(b.recordId))[0]?.status).toBe('skipped');
    expect((await analysesOf(c.recordId))[0]?.status).toBe('skipped');
  });
});

describe('予約で録ったDR（cm-detection.md §4.27）', () => {
  /** 予約で録ったDR（recorded）を1本作る。全録の記録の番号はない */
  async function addReserved(options: { endedMinutesAgo?: number; name?: string } = {}) {
    sequence += 1;
    const duration = 30 * MIN;
    const recordedTo = new Date(NOW.getTime() - (options.endedMinutesAgo ?? 60 + sequence) * MIN);
    const recordedFrom = new Date(recordedTo.getTime() - duration);
    const programId = 327380104090000 + sequence;
    await world.db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id: programId,
        mirakcProgramId: programId,
        channelId: world.channelId,
        eventId: sequence,
        startAt: recordedFrom,
        endAt: recordedTo,
        durationMs: duration,
        name: options.name ?? `予約${sequence}`,
        genres: [DRAMA],
      });
    const recordingId = await ensureReservationRecording(world.db, {
      programId,
      reservationId: 9000 + sequence,
      recordedFrom,
    });
    const path = `/srv/mirune/archive/main/reserved-${sequence}.ts`;
    const [media] = await world.db
      .insert(programMedia)
      .values({
        programId,
        recordingId,
        kind: 'broadcast',
        status: 'recorded',
        storageId: world.archiveId,
        path,
        sizeBytes: 2_000_000_000,
        recordedFrom,
        recordedTo,
        durationMs: duration,
        // 期限は過ぎている（変換済みがないうちは自動削除が消さないので、DRはあり続ける）
        expiresAt: new Date(NOW.getTime() - 3 * HOUR),
      })
      .returning({ id: programMedia.id });
    return { programId, recordingId, mediaId: media?.id ?? 0, path };
  }

  const analysesOfRecording = (recordingId: number) =>
    world.db.select().from(cmAnalyses).where(eq(cmAnalyses.recordingId, recordingId));

  it('予約で録ったDRを、ファイルを添えて積む。全録の記録の番号は付けない。期限が過ぎていても積む', async () => {
    const reserved = await addReserved();
    const live = await addRecording({});
    await addLogo();

    expect(await enqueueCmDetections(deps())).toBe(2);
    const jobs = await queuedJobs();
    const job = jobs.find((j) => j.payload.recordingId === reserved.recordingId);
    expect(job?.payload).toMatchObject({
      recordingId: reserved.recordingId,
      file: { path: reserved.path },
      expectedSizeBytes: 2_000_000_000,
      overwriteAtMs: null,
      programId: reserved.programId,
    });
    expect(job?.payload.recorder).toBeUndefined();
    expect(job?.payload.recordId).toBeUndefined();
    expect(job?.payload.archive).toBeUndefined();
    // 全録の記録は（fileがない）。上書きの近い全録の記録のほうが先
    expect(jobs.find((j) => j.payload.recordingId === live.recordingId)?.payload.file).toBe(
      undefined,
    );
    expect(jobs[0]?.payload.recordingId).toBe(live.recordingId);

    const [row] = await analysesOfRecording(reserved.recordingId);
    expect(row).toMatchObject({ status: 'queued', recordingId: reserved.recordingId });
    // 次の突き合わせで二重に積まない
    expect(await enqueueCmDetections(deps())).toBe(0);
  });

  it('録画が終わっていない予約・通販の番組・CM解析しないジャンルは積まない。時間帯に関わらず積む', async () => {
    const shopping = await addReserved();
    await world.db
      .update(programs)
      .set({ genres: [SHOPPING] })
      .where(eq(programs.id, shopping.programId));
    const news = await addReserved();
    await world.db
      .update(programs)
      .set({ genres: [NEWS] })
      .where(eq(programs.id, news.programId));
    const open = await addReserved();
    await world.db
      .update(programMedia)
      .set({ recordedTo: new Date(NOW.getTime() + 10 * MIN) })
      .where(eq(programMedia.id, open.mediaId));
    // 残す時間帯の外（どの時間帯も外）でも、予約は変換するので検出する
    await world.db.update(channels).set({ keepHoursMask: 0 });
    const off = await addReserved();
    await addLogo();

    expect(await enqueueCmDetections(deps())).toBe(1);
    expect((await queuedJobs()).map((j) => j.payload.recordingId)).toEqual([off.recordingId]);
  });

  it('結果を登録すると区間が入り、DRの再生の原点が入る。変換済みの行は同じ録画で結ばれる', async () => {
    const reserved = await addReserved();
    await addLogo();
    await enqueueCmDetections(deps());
    const [analysis] = await analysesOfRecording(reserved.recordingId);
    if (analysis === undefined) throw new Error('行がない');

    const base = segmentsPayload(analysis, 0);
    delete base.recorder;
    delete base.recordId;
    expect(
      await handle({ ...base, recordingId: reserved.recordingId, playOriginPts: 1_036_000 }),
    ).toBe('done');
    const [done] = await analysesOfRecording(reserved.recordingId);
    expect(done).toMatchObject({
      status: 'done',
      originPts: 1_000_000,
      segments: [{ startMs: 600_000, endMs: 690_000, label: 'CM' }],
    });
    const [media] = await world.db
      .select({ origin: programMedia.playOriginPts })
      .from(programMedia)
      .where(eq(programMedia.id, reserved.mediaId));
    expect(media?.origin).toBe(1_036_000);
  });

  it('待ちの片づけは、DRが消えるまで取り下げない。消えたら取り下げる。DRの変換を待たない', async () => {
    const reserved = await addReserved();
    await addLogo();
    await enqueueCmDetections(deps());
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 0, requeued: 0 });
    expect((await analysesOfRecording(reserved.recordingId))[0]?.status).toBe('queued');
    // 変換が待ち・実行中でも、予約で録ったDRの検出は変換を待たせない（録画データを残さない）
    await world.db.insert(programMedia).values({
      programId: reserved.programId,
      recordingId: reserved.recordingId,
      kind: 'converted',
      status: 'encoding',
    });
    await world.queues.cmDetect.obliterate({ force: true });
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 0, requeued: 1 });
    expect((await queuedJobs())[0]?.payload.convertMediaId).toBeUndefined();

    await world.db
      .update(programMedia)
      .set({ deletedAt: NOW })
      .where(eq(programMedia.id, reserved.mediaId));
    expect(await sweepCmAnalyses(deps())).toEqual({ skipped: 1, requeued: 0 });
    expect((await analysesOfRecording(reserved.recordingId))[0]).toMatchObject({
      status: 'skipped',
      skipReason: 'overwritten',
    });
  });

  it('DRが消えて変換済みのみの予約の番組は調べない', async () => {
    const reserved = await addReserved();
    await world.db
      .update(programMedia)
      .set({ status: 'deleted', deletedAt: NOW })
      .where(eq(programMedia.id, reserved.mediaId));
    await addLogo();
    expect(await enqueueCmDetections(deps())).toBe(0);
  });
});

describe('DR（放送画質）のまま残した番組のサムネイル（docs/design/dr-store.md §4）', () => {
  const thumbnailJobs = async () =>
    (await world.queues.cmOrigin.getJobs(['waiting', 'prioritized', 'delayed'])).map((job) => ({
      id: job.id,
      payload: cmOriginPayloadSchema.parse(job.data),
    }));
  /** 保存先にコピーしたDRの行にする */
  const copy = async (mediaId: number, over: { thumbnailPath?: string } = {}) => {
    const path = `/srv/mirune/archive/main/局/2026/11/${mediaId}-1-broadcast.ts`;
    await world.db
      .update(programMedia)
      .set({ status: 'copied', path, convertSkipReason: 'dr_store', ...over })
      .where(eq(programMedia.id, mediaId));
    return path;
  };
  afterEach(async () => {
    await writeSetting(world.db, 'store.mode', 'convert');
  });

  it('DRのまま残す間のみ、コピーが済んでサムネイルのないDRを積む。変換済みのサムネイルがある番組は積まない', async () => {
    const a = await addRecording({ endedMinutesAgo: 8 * 60 });
    const pathA = await copy(a.mediaId);
    const b = await addRecording({ endedMinutesAgo: 8 * 60 + 2 });
    await copy(b.mediaId, { thumbnailPath: '/x.jpg' });
    const c = await addRecording({ endedMinutesAgo: 8 * 60 + 3 });
    await copy(c.mediaId);
    const converted = await world.addConverted({ recordedFrom: new Date(NOW.getTime() - HOUR) });
    await world.db
      .update(programMedia)
      .set({ programId: c.programId })
      .where(eq(programMedia.id, converted.mediaId));
    // 全録の記録にしかない（コピーしていない）DRは積まない
    const ring = await addRecording({ endedMinutesAgo: 8 * 60 + 4 });

    expect(await enqueueBroadcastThumbnails(deps(), NOW.getTime())).toBe(0);
    await writeSetting(world.db, 'store.mode', 'dr');
    expect(await enqueueBroadcastThumbnails(deps(), NOW.getTime())).toBe(1);
    const jobs = await thumbnailJobs();
    expect(jobs.map((job) => job.id)).toEqual([`broadcast-thumbnail-${a.mediaId}`]);
    expect(jobs[0]?.payload).toMatchObject({
      kind: 'broadcast-thumbnail',
      mediaId: a.mediaId,
      path: pathA,
      thumbnailPath: pathA.replace(/\.ts$/, '.jpg'),
      durationMs: 30 * MIN,
      cm: null,
    });
    expect(jobs.map((job) => job.payload.mediaId)).not.toContain(ring.mediaId);
    // 2回目は同じジョブIDで積まない
    await enqueueBroadcastThumbnails(deps(), NOW.getTime());
    expect(await thumbnailJobs()).toHaveLength(1);
  });

  it('CM解析が順番待ちなら、放送の終わりから6時間まで待つ', async () => {
    await writeSetting(world.db, 'store.mode', 'dr');
    const a = await addRecording({ endedMinutesAgo: 60 });
    await copy(a.mediaId);
    const logo = await addLogo();
    await world.db.insert(cmAnalyses).values({
      recordingId: a.recordingId,
      logoId: logo.id,
      status: 'queued',
      methodVersion: CM_METHOD_VERSION,
    });
    expect(await enqueueBroadcastThumbnails(deps(), NOW.getTime())).toBe(0);
    expect(await enqueueBroadcastThumbnails(deps(), NOW.getTime() + 6 * HOUR)).toBe(1);
  });

  it('登録は、ファイルのあるDRの行で、ファイルの隣のパスのときだけ書く', async () => {
    const a = await addRecording({ endedMinutesAgo: 60 });
    const path = await copy(a.mediaId);
    const register = (thumbnailPath: string) =>
      handleThumbnailRegistry(deps(), {
        kind: 'register-thumbnail',
        mediaId: a.mediaId,
        thumbnailPath,
      });
    expect(await register('/elsewhere.jpg')).toBe('unchanged');
    expect(await register(path.replace(/\.ts$/, '.jpg'))).toBe('registered');
    const [row] = await world.db
      .select({ thumbnailPath: programMedia.thumbnailPath })
      .from(programMedia)
      .where(eq(programMedia.id, a.mediaId));
    expect(row?.thumbnailPath).toBe(path.replace(/\.ts$/, '.jpg'));
  });
});
