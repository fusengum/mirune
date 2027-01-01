import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  channels,
  cmAnalyses,
  cmLogos,
  ensureTimeshiftRecording,
  programMedia,
  programs,
  recordings,
} from '@mirune/shared/db';
import {
  type CmCheck,
  type CmLogoPayload,
  type RegistryPayload,
  cmLogoPayloadSchema,
  jobIds,
  redisKeys,
} from '@mirune/shared/queue';
import { type World, startWorld } from '../../testing/world';
import {
  CM_LOGO_CHECK_STALL_MS,
  chooseCheckTargets,
  handleCmLogoRegistry,
  isCmRegistryPayload,
  publishActiveCmLogos,
  retryLostCmLogoChecks,
  sweepStalledCmLogoChecks,
} from './cm-logos';
import { withRecording } from '@mirune/shared/testing';

/*
 * CMスキップのロゴ作りの登録（coordinator）の結合テスト：本物のPostgres・Redis。encoderは動かさず、
 * cm-logoキューに積まれたペイロードと、cm_logosの状態の移り変わりを見る。
 */

let world: World;
const MIN = 60_000;
const NOW = new Date('2026-11-09T12:00:00+09:00');
const RECORDER = 'ch_3273801040';

beforeAll(async () => {
  world = await startWorld();
}, 120_000);

afterAll(async () => {
  await world.stop();
});

let sequence = 0;

/** 終わった録画（放送画質の行）を1本作る */
async function addRecording(options: {
  name: string;
  endedMinutesAgo: number;
  durationMinutes?: number;
  overwriteInMinutes?: number;
  channelId?: number;
  genres?: { lv1: number; lv2?: number }[];
}): Promise<{ programId: number; recordId: number; recordingId: number }> {
  sequence += 1;
  const duration = (options.durationMinutes ?? 30) * MIN;
  const recordedTo = new Date(NOW.getTime() - options.endedMinutesAgo * MIN);
  const recordedFrom = new Date(recordedTo.getTime() - duration);
  const programId = 327380104090000 + sequence;
  const recordId = Math.floor(recordedFrom.getTime() / 1000);
  await world.db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: options.channelId ?? world.channelId,
      eventId: sequence,
      startAt: recordedFrom,
      endAt: recordedTo,
      durationMs: duration,
      name: options.name,
      genres: options.genres ?? [],
    });
  const media = await withRecording(world.db, {
    programId,
    kind: 'broadcast',
    status: 'available',
    mirakcRecorder: RECORDER,
    mirakcRecordId: recordId,
    recordedFrom,
    recordedTo,
    durationMs: duration,
    sizeBytes: 3_600_000_000,
    estimatedOverwriteAt: new Date(NOW.getTime() + (options.overwriteInMinutes ?? 24 * 60) * MIN),
  });
  await world.db.insert(programMedia).values(media);
  return { programId, recordId, recordingId: media.recordingId };
}

async function addLogo(
  source: { programId: number; recordingId: number },
  status = 'draft' as const,
) {
  const [logo] = await world.db
    .insert(cmLogos)
    .values({
      channelId: world.channelId,
      version: 1,
      status,
      sourceRecordingId: source.recordingId,
      sourceProgramId: source.programId,
    })
    .returning();
  if (logo === undefined) throw new Error('ロゴの行を作れなかった');
  return logo;
}

const logoRow = async (id: number) =>
  (await world.db.select().from(cmLogos).where(eq(cmLogos.id, id)))[0];

const deps = () => world.deps({ now: () => NOW, mirakcABaseUrl: 'http://mirakc-a:40772' });

async function handle(payload: RegistryPayload): Promise<string> {
  if (!isCmRegistryPayload(payload)) throw new Error('ロゴ作りの登録ではない');
  return handleCmLogoRegistry(deps(), payload);
}

async function queued(): Promise<CmLogoPayload[]> {
  const jobs = await world.queues.cmLogo.getJobs(['waiting', 'prioritized', 'delayed']);
  return jobs.map((job) => cmLogoPayloadSchema.parse(job.data));
}

/** 場面の1枚は別のキュー（cm-logo-frame） */
async function queuedFrames(): Promise<CmLogoPayload[]> {
  const jobs = await world.queues.cmLogoFrame.getJobs(['waiting', 'prioritized', 'delayed']);
  return jobs.map((job) => cmLogoPayloadSchema.parse(job.data));
}

beforeEach(async () => {
  await world.reset();
  await world.db.delete(cmLogos);
  await world.queues.cmLogo.obliterate({ force: true });
  await world.queues.cmLogoFrame.obliterate({ force: true });
  sequence = 0;
});

const check = (over: Partial<CmCheck>): CmCheck => ({
  recorder: RECORDER,
  recordId: 1,
  programId: null,
  source: false,
  matchRate: 0.8,
  durationMs: 30 * MIN,
  originPts: 123,
  segments: [{ startMs: 600_000, endMs: 660_000, thumbs: [] }],
  metrics: {},
  ...over,
});

describe('ロゴ作りの依頼と登録', () => {
  it('場面の依頼で、録画と保存先を入れたlogo-framesを場面のキューに積み、結果を登録する', async () => {
    const source = await addRecording({ name: 'アニメ', endedMinutesAgo: 60 });
    const logo = await addLogo(source);

    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'frames' })).toBe(
      'queued',
    );
    // 解析・確かめのキューには並べない（後ろで待たせない）
    expect(await queued()).toEqual([]);
    const [job] = await queuedFrames();
    expect(job).toMatchObject({
      kind: 'logo-frames',
      logoId: logo.id,
      channelId: world.channelId,
      serviceId: 1040,
      attempt: 1,
      round: 0,
      mirakcABaseUrl: 'http://mirakc-a:40772',
      targetStorage: { id: world.archiveId, path: world.storageDir },
      source: {
        recorder: RECORDER,
        recordId: source.recordId,
        programId: source.programId,
        expectedSizeBytes: 3_600_000_000,
        durationMs: 30 * MIN,
      },
    });
    expect((await logoRow(logo.id))?.storageId).toBe(world.archiveId);

    // 古い依頼の結果は登録しない
    const frames = [{ index: 0, sec: 180, file: 'frame-r0-00.jpg' }];
    expect(
      await handle({
        kind: 'register-cm-frames',
        logoId: logo.id,
        attempt: 0,
        round: 0,
        frame: { width: 1440, height: 1080 },
        frames,
      }),
    ).toBe('stale');
    expect(
      await handle({
        kind: 'register-cm-frames',
        logoId: logo.id,
        attempt: 1,
        round: 0,
        frame: { width: 1440, height: 1080 },
        frames,
      }),
    ).toBe('registered');
    expect(await logoRow(logo.id)).toMatchObject({
      frameWidth: 1440,
      frameHeight: 1080,
      frames: { round: 0, items: frames, selected: null },
    });
  });

  it('DRが残っていなければ、場面を出さずに理由を残す', async () => {
    const source = await addRecording({ name: 'アニメ', endedMinutesAgo: 60 });
    const logo = await addLogo(source);
    await world.db.update(programMedia).set({ status: 'overwritten' });
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'frames' })).toBe(
      'record_gone',
    );
    expect(await queuedFrames()).toEqual([]);
    expect(await logoRow(logo.id)).toMatchObject({ status: 'draft', error: 'record_gone' });
  });

  it('解析 → 確かめ → 判定まで進む（確かめは解析に使った録画と、別の番組2本）', async () => {
    const source = await addRecording({ name: 'アニメ', endedMinutesAgo: 60 });
    // 別の番組（新しい順）、同じ番組の別の回、短い番組、上書きが近い番組
    const other1 = await addRecording({ name: 'ドラマ', endedMinutesAgo: 30 });
    const sameShow = await addRecording({ name: 'アニメ', endedMinutesAgo: 20 });
    await addRecording({ name: 'ニュース', endedMinutesAgo: 10, durationMinutes: 10 });
    await addRecording({ name: '映画', endedMinutesAgo: 5, overwriteInMinutes: 10 });
    const other2 = await addRecording({ name: 'バラエティ', endedMinutesAgo: 120 });
    const logo = await addLogo(source);
    await world.db
      .update(cmLogos)
      .set({
        status: 'scanning',
        frameWidth: 1440,
        frameHeight: 1080,
        rectX: 1310,
        rectY: 70,
        rectW: 110,
        rectH: 46,
      })
      .where(eq(cmLogos.id, logo.id));

    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'scan' })).toBe('queued');
    const [scan] = await queued();
    expect(scan).toMatchObject({
      kind: 'logo-scan',
      attempt: 1,
      frame: { width: 1440, height: 1080 },
      rect: { x: 1310, y: 70, w: 110, h: 46 },
    });

    // encoderがRedisに置いたロゴのデータ
    const lgd = Buffer.from('<logo data file ver0.1>fake');
    const sha = createHash('sha256').update(lgd).digest('hex');
    await world.redis.set(redisKeys.cmLogoLgd(logo.id), lgd);
    const stats = {
      scenes: 3600,
      uniformScenes: 900,
      overlapScenes: 700,
      validPixels: 1200,
      meanOpacity: 0.3,
      backgroundThreshold: 12,
      cpuSec: 30,
      elapsedSec: 120,
    };
    expect(
      await handle({
        kind: 'register-cm-scan',
        logoId: logo.id,
        attempt: 1,
        lgdSha256: sha,
        preview: 'logo-a1.png',
        stats,
      }),
    ).toBe('registered');
    const scanned = await logoRow(logo.id);
    expect(scanned).toMatchObject({
      status: 'checking',
      lgdSha256: sha,
      scan: { ...stats, preview: 'logo-a1.png' },
    });
    expect(Buffer.compare(scanned?.lgd ?? Buffer.alloc(0), lgd)).toBe(0);

    const checkJob = (await queued()).find((job) => job.kind === 'logo-check');
    expect(checkJob?.kind).toBe('logo-check');
    if (checkJob?.kind !== 'logo-check') return;
    expect(checkJob.lgdSha256).toBe(sha);
    expect(checkJob.targets.map((t) => [t.recordId, t.source])).toEqual([
      [source.recordId, true],
      [other1.recordId, false],
      [other2.recordId, false],
    ]);

    // 録画ごとの結果。最後の1本で判定する（低い方の一致率で「確認してください」）
    expect(
      await handle({
        kind: 'register-cm-check',
        logoId: logo.id,
        attempt: 1,
        check: check({ recordId: other1.recordId, matchRate: 0.62 }),
        final: false,
      }),
    ).toBe('partial');
    expect(
      await handle({
        kind: 'register-cm-check',
        logoId: logo.id,
        attempt: 1,
        check: check({ recordId: source.recordId, source: true, matchRate: 0.83 }),
        final: false,
      }),
    ).toBe('partial');
    expect(
      await handle({
        kind: 'register-cm-check',
        logoId: logo.id,
        attempt: 1,
        check: check({
          recordId: other2.recordId,
          matchRate: 0,
          error: 'record_gone',
          segments: [],
        }),
        final: true,
      }),
    ).toBe('replacing');
    // 確かめられなかった1本の代わりに、残る録画（同じ番組の別の回）を確かめる（docs/design/cm-detection.md §4.19の2）
    const replacement = (await queued()).find(
      (job) => job.kind === 'logo-check' && job.attempt === 2,
    );
    if (replacement?.kind !== 'logo-check') throw new Error('代わりの録画を積んでいない');
    expect(replacement.targets.map((t) => [t.recordId, t.source])).toEqual([
      [sameShow.recordId, false],
    ]);
    expect(
      await handle({
        kind: 'register-cm-check',
        logoId: logo.id,
        attempt: 2,
        check: check({ recordId: sameShow.recordId, matchRate: 0.8 }),
        final: true,
      }),
    ).toBe('caution');
    const done = await logoRow(logo.id);
    expect(done).toMatchObject({ status: 'ready', verdict: 'caution', error: null });
    expect((done?.checks as CmCheck[]).map((c) => [c.recordId, c.source])).toEqual([
      [source.recordId, true],
      [other1.recordId, false],
      [other2.recordId, false],
      [sameShow.recordId, false],
    ]);
  });

  it('読み込んだロゴのデータの確かめ：Redisにデータを置いてlogo-checkを積み、同じ目安で判定する', async () => {
    const source = await addRecording({ name: 'アニメ', endedMinutesAgo: 60 });
    const other = await addRecording({ name: 'ドラマ', endedMinutesAgo: 30 });
    const lgd = Buffer.from('<logo data file ver0.1>imported');
    const sha = createHash('sha256').update(lgd).digest('hex');
    const logo = await addLogo(source);
    // 下書きのままでは積まない（webが確かめ中にしてから頼む）
    await world.db
      .update(cmLogos)
      .set({
        lgd,
        lgdSha256: sha,
        frameWidth: 1440,
        frameHeight: 1080,
        params: { import: { kind: 'lgd2' } },
      })
      .where(eq(cmLogos.id, logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'check' })).toBe('stale');
    await world.db.update(cmLogos).set({ status: 'checking' }).where(eq(cmLogos.id, logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'check' })).toBe(
      'queued',
    );
    const stored = await world.redis.getBuffer(redisKeys.cmLogoLgd(logo.id));
    expect(Buffer.compare(stored ?? Buffer.alloc(0), lgd)).toBe(0);
    const [job] = await queued();
    expect(job).toMatchObject({
      kind: 'logo-check',
      attempt: 1,
      lgdSha256: sha,
      frame: { width: 1440, height: 1080 },
    });
    if (job?.kind !== 'logo-check') return;
    expect(job.targets.map((t) => [t.recordId, t.source])).toEqual([
      [source.recordId, true],
      [other.recordId, false],
    ]);
    expect((await logoRow(logo.id))?.params).toMatchObject({
      attempt: 1,
      import: { kind: 'lgd2' },
    });

    expect(
      await handle({
        kind: 'register-cm-check',
        logoId: logo.id,
        attempt: 1,
        check: check({ recordId: source.recordId, source: true, matchRate: 0.81 }),
        final: false,
      }),
    ).toBe('partial');
    expect(
      await handle({
        kind: 'register-cm-check',
        logoId: logo.id,
        attempt: 1,
        check: check({ recordId: other.recordId, matchRate: 0.12 }),
        final: true,
      }),
    ).toBe('poor');
    expect(await logoRow(logo.id)).toMatchObject({ status: 'ready', verdict: 'poor' });
  });

  it('読み込んだロゴのデータの確かめで、使える録画がなければ失敗にする', async () => {
    const source = await addRecording({ name: 'アニメ', endedMinutesAgo: 60 });
    const logo = await addLogo(source);
    await world.db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(eq(programMedia.programId, source.programId));
    await world.db
      .update(cmLogos)
      .set({
        status: 'checking',
        lgd: Buffer.from('x'),
        lgdSha256: 'x',
        frameWidth: 1440,
        frameHeight: 1080,
      })
      .where(eq(cmLogos.id, logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'check' })).toBe(
      'no_targets',
    );
    expect(await logoRow(logo.id)).toMatchObject({ status: 'failed', error: 'record_gone' });
  });

  it('解析の失敗は失敗に、中止したあと（下書きに戻した）の結果は捨てる', async () => {
    const source = await addRecording({ name: 'アニメ', endedMinutesAgo: 60 });
    const logo = await addLogo(source);
    await world.db
      .update(cmLogos)
      .set({
        status: 'scanning',
        frameWidth: 1440,
        frameHeight: 1080,
        rectX: 1310,
        rectY: 70,
        rectW: 110,
        rectH: 46,
      })
      .where(eq(cmLogos.id, logo.id));
    await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'scan' });

    expect(
      await handle({
        kind: 'register-cm-failed',
        logoId: logo.id,
        attempt: 1,
        step: 'logo-scan',
        reason: 'few_uniform_scenes',
        message: '場面が足りない',
      }),
    ).toBe('registered');
    expect(await logoRow(logo.id)).toMatchObject({ status: 'failed', error: 'few_uniform_scenes' });

    // 選び直して中止（webが下書きに戻す）したあとに届いた結果
    await world.db.update(cmLogos).set({ status: 'scanning' }).where(eq(cmLogos.id, logo.id));
    await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'scan' });
    await world.db.update(cmLogos).set({ status: 'draft' }).where(eq(cmLogos.id, logo.id));
    await world.redis.set(redisKeys.cmLogoLgd(logo.id), 'x');
    expect(
      await handle({
        kind: 'register-cm-scan',
        logoId: logo.id,
        attempt: 2,
        lgdSha256: createHash('sha256').update('x').digest('hex'),
        preview: 'logo-a2.png',
        stats: {
          scenes: 1,
          uniformScenes: 1,
          overlapScenes: 1,
          validPixels: 1,
          meanOpacity: 0.1,
          backgroundThreshold: 12,
          cpuSec: 1,
          elapsedSec: 1,
        },
      }),
    ).toBe('stale');
    expect(await logoRow(logo.id)).toMatchObject({ status: 'draft', lgd: null });
  });

  it('確かめの録画がすべて調べられなければ失敗にする', async () => {
    const source = await addRecording({ name: 'アニメ', endedMinutesAgo: 60 });
    const logo = await addLogo(source);
    await world.db
      .update(cmLogos)
      .set({ status: 'checking', params: { attempt: 3 } })
      .where(eq(cmLogos.id, logo.id));
    expect(
      await handle({
        kind: 'register-cm-check',
        logoId: logo.id,
        attempt: 3,
        check: check({
          recordId: source.recordId,
          source: true,
          matchRate: 0,
          error: 'tool_failed',
        }),
        final: true,
      }),
    ).toBe('failed');
    expect(await logoRow(logo.id)).toMatchObject({ status: 'failed', verdict: null });
  });

  it('使用中のロゴのデータを、起動時と依頼でRedisに期限なしで置く', async () => {
    const source = await addRecording({ name: 'アニメ', endedMinutesAgo: 60 });
    const logo = await addLogo(source);
    const lgd = Buffer.from('lgd-bytes');
    await world.db
      .update(cmLogos)
      .set({ status: 'active', frameWidth: 1440, frameHeight: 1080, lgd })
      .where(eq(cmLogos.id, logo.id));
    expect(await publishActiveCmLogos(deps())).toBe(0);
    expect(await world.redis.getBuffer(redisKeys.cmLogoLgd(logo.id))).toEqual(lgd);
    expect(await world.redis.ttl(redisKeys.cmLogoLgd(logo.id))).toBe(-1);
    await world.redis.del(redisKeys.cmLogoLgd(logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'publish' })).toBe(
      'published',
    );
    expect(await world.redis.getBuffer(redisKeys.cmLogoLgd(logo.id))).toEqual(lgd);
  });

  it('確かめの録画はほかの局のものを使わない', async () => {
    const [other] = await world.db
      .insert(channels)
      .values({
        networkId: 32738,
        serviceId: 1048,
        mirakcServiceId: 32738 * 100000 + 1048,
        name: 'TBS',
        type: 'GR',
        channel: '22',
        transportGroup: 'GR22',
      })
      .returning();
    const source = await addRecording({ name: 'アニメ', endedMinutesAgo: 60 });
    await addRecording({ name: 'ドラマ', endedMinutesAgo: 30, channelId: other?.id ?? 0 });
    const logo = await addLogo(source);
    const [channel] = await world.db
      .select()
      .from(channels)
      .where(eq(channels.id, world.channelId));
    if (channel === undefined) throw new Error('局がない');
    const targets = await chooseCheckTargets(deps(), logo, channel);
    expect(targets.map((t) => t.recordId)).toEqual([source.recordId]);
    await world.reset();
    await world.db.delete(channels).where(eq(channels.id, other?.id ?? 0));
  });
});

describe('確かめの強さ（§4.19）', () => {
  const SHOPPING = [{ lv1: 0x2, lv2: 0x4 }];
  const DRAMA = [{ lv1: 0x3, lv2: 0x0 }];
  const ANIME = [{ lv1: 0x7, lv2: 0x0 }];
  const INFO = [{ lv1: 0x2, lv2: 0x1 }];
  const LGD = Buffer.from('<logo data file ver0.1>robust');
  const SHA = createHash('sha256').update(LGD).digest('hex');

  async function channelRow() {
    const [channel] = await world.db
      .select()
      .from(channels)
      .where(eq(channels.id, world.channelId));
    if (channel === undefined) throw new Error('局がない');
    return channel;
  }

  /** 解析が済んで確かめ中のロゴ（attemptは1、解析のあとの確かめ） */
  async function checkingLogo(
    source: { programId: number; recordId: number; recordingId: number },
    params: Record<string, unknown> = {
      attempt: 1,
      checkRun: { mode: 'initial', replacements: 0 },
    },
    scan: Record<string, unknown> | null = null,
  ) {
    const logo = await addLogo(source);
    await world.db
      .update(cmLogos)
      .set({
        status: 'checking',
        frameWidth: 1920,
        frameHeight: 1080,
        lgd: LGD,
        lgdSha256: SHA,
        params,
        scan,
      })
      .where(eq(cmLogos.id, logo.id));
    return logo;
  }

  const registerFinal = (logoId: number, attempt: number, c: CmCheck, final = true) =>
    handle({ kind: 'register-cm-check', logoId, attempt, check: c, final });

  it('確かめの録画は通販の番組を外し、解析に使った番組とジャンルの違う番組を先に選ぶ', async () => {
    const source = await addRecording({ name: '暗闇の剣士', endedMinutesAgo: 600, genres: DRAMA });
    // 新しい順：通販、同じジャンルの別の番組、アニメ、情報
    await addRecording({ name: '生 ショッピング', endedMinutesAgo: 30, genres: SHOPPING });
    const drama = await addRecording({ name: '中国の時代劇', endedMinutesAgo: 90, genres: DRAMA });
    const anime = await addRecording({ name: 'アニメ', endedMinutesAgo: 150, genres: ANIME });
    const info = await addRecording({ name: '旅の情報', endedMinutesAgo: 210, genres: INFO });
    const logo = await addLogo(source);
    const targets = await chooseCheckTargets(deps(), logo, await channelRow());
    expect(targets.map((t) => [t.recordId, t.source])).toEqual([
      [source.recordId, true],
      [anime.recordId, false],
      [info.recordId, false],
    ]);
    // 利用者が入れ替えて外した録画は選ばない
    await world.db
      .update(cmLogos)
      .set({ params: { checkExcluded: [{ recorder: RECORDER, recordId: anime.recordId }] } })
      .where(eq(cmLogos.id, logo.id));
    const again = await chooseCheckTargets(
      deps(),
      (await logoRow(logo.id)) ?? logo,
      await channelRow(),
    );
    expect(again.map((t) => t.recordId)).toEqual([source.recordId, info.recordId, drama.recordId]);
  });

  it('ロゴが出ていない録画があれば、代わりの録画を1本ずつ確かめ、上限で止めて判定する', async () => {
    const source = await addRecording({ name: '暗闇の剣士', endedMinutesAgo: 600, genres: DRAMA });
    const other1 = await addRecording({ name: 'アニメ', endedMinutesAgo: 30, genres: ANIME });
    const other2 = await addRecording({ name: '旅の情報', endedMinutesAgo: 60, genres: INFO });
    const spare1 = await addRecording({ name: '映画', endedMinutesAgo: 90, genres: [{ lv1: 6 }] });
    const spare2 = await addRecording({
      name: 'スポーツ',
      endedMinutesAgo: 120,
      genres: [{ lv1: 1 }],
    });
    await addRecording({ name: 'ニュース', endedMinutesAgo: 150, genres: [{ lv1: 0 }] });
    const logo = await checkingLogo(source);

    await registerFinal(
      logo.id,
      1,
      check({ recordId: source.recordId, source: true, matchRate: 0.83 }),
      false,
    );
    await registerFinal(logo.id, 1, check({ recordId: other1.recordId, matchRate: 0.81 }), false);
    // 3本目にロゴが出ていない（0 %）→ 代わりの録画を確かめる
    expect(
      await registerFinal(
        logo.id,
        1,
        check({ recordId: other2.recordId, matchRate: 0, segments: [] }),
      ),
    ).toBe('replacing');
    let row = await logoRow(logo.id);
    expect(row).toMatchObject({
      status: 'checking',
      params: { attempt: 2, checkRun: { mode: 'initial', replacements: 1 } },
    });
    expect((row?.checks as CmCheck[]).map((c) => c.recordId)).toEqual([
      source.recordId,
      other1.recordId,
      other2.recordId,
    ]);
    let [job] = (await queued()).filter((j) => j.kind === 'logo-check' && j.attempt === 2);
    expect(job).toMatchObject({ kind: 'logo-check', attempt: 2, progressBase: 3, lgdSha256: SHA });
    if (job?.kind !== 'logo-check') return;
    expect(job.targets.map((t) => [t.recordId, t.source])).toEqual([[spare1.recordId, false]]);
    expect(await world.redis.getBuffer(redisKeys.cmLogoLgd(logo.id))).toEqual(LGD);

    // 代わりの1本もロゴが出ていない → もう1本（上限の2本まで）
    expect(
      await registerFinal(
        logo.id,
        2,
        check({ recordId: spare1.recordId, matchRate: 0.01, segments: [] }),
      ),
    ).toBe('replacing');
    [job] = (await queued()).filter((j) => j.kind === 'logo-check' && j.attempt === 3);
    if (job?.kind !== 'logo-check') throw new Error('代わりの録画を積んでいない');
    expect(job.targets.map((t) => t.recordId)).toEqual([spare2.recordId]);
    expect(job.progressBase).toBe(4);

    // 上限に届いたので、ロゴが出ていた別の録画1本で判定する（「確認してください」まで）
    expect(
      await registerFinal(
        logo.id,
        3,
        check({ recordId: spare2.recordId, matchRate: 0, segments: [] }),
      ),
    ).toBe('caution');
    row = await logoRow(logo.id);
    expect(row).toMatchObject({ status: 'ready', verdict: 'caution' });
    expect((row?.checks as CmCheck[]).length).toBe(5);
  });

  it('外したあとに別の録画が残らず、代わりもなければ使えない（解析に使った録画だけで決めない）', async () => {
    const source = await addRecording({ name: '暗闇の剣士', endedMinutesAgo: 600, genres: DRAMA });
    const other = await addRecording({ name: '朝の番組', endedMinutesAgo: 30, genres: INFO });
    const logo = await checkingLogo(source);
    await registerFinal(
      logo.id,
      1,
      check({ recordId: source.recordId, source: true, matchRate: 0.83 }),
      false,
    );
    expect(
      await registerFinal(
        logo.id,
        1,
        check({ recordId: other.recordId, matchRate: 0, segments: [] }),
      ),
    ).toBe('poor');
    expect(await logoRow(logo.id)).toMatchObject({ status: 'ready', verdict: 'poor' });
  });

  it('低いほうがすでに目安を下回れば代わりを確かめず、周りが単色ばかりのロゴは「使えます」にしない', async () => {
    const source = await addRecording({ name: '暗闇の剣士', endedMinutesAgo: 600, genres: DRAMA });
    const drama = await addRecording({ name: '中国の時代劇', endedMinutesAgo: 30, genres: DRAMA });
    const shop = await addRecording({ name: '朝の番組', endedMinutesAgo: 60, genres: INFO });
    await addRecording({ name: 'アニメ', endedMinutesAgo: 90, genres: ANIME });
    // 実際の解析の数（4931場面のうち単色3631）
    const scan = {
      scenes: 4931,
      uniformScenes: 3631,
      overlapScenes: 3546,
      validPixels: 2246,
      meanOpacity: 0.249,
      backgroundThreshold: 12,
      cpuSec: 47,
      elapsedSec: 244,
      preview: 'logo-a2.png',
    };
    const poor = await checkingLogo(source, undefined, scan);
    await registerFinal(
      poor.id,
      1,
      check({ recordId: source.recordId, source: true, matchRate: 0.785 }),
      false,
    );
    await registerFinal(poor.id, 1, check({ recordId: drama.recordId, matchRate: 0.184 }), false);
    expect(
      await registerFinal(
        poor.id,
        1,
        check({ recordId: shop.recordId, matchRate: 0, segments: [] }),
      ),
    ).toBe('poor');
    expect(await queued()).toEqual([]);

    await world.db.delete(cmLogos);
    const capped = await checkingLogo(source, undefined, scan);
    await registerFinal(
      capped.id,
      1,
      check({ recordId: source.recordId, source: true, matchRate: 0.8 }),
      false,
    );
    await registerFinal(capped.id, 1, check({ recordId: drama.recordId, matchRate: 0.79 }), false);
    expect(
      await registerFinal(capped.id, 1, check({ recordId: shop.recordId, matchRate: 0.81 })),
    ).toBe('caution');
  });

  it('入れ替えた1本の確かめ：その1本だけ積み、ロゴが出ていなくても代わりは確かめない', async () => {
    const source = await addRecording({ name: '暗闇の剣士', endedMinutesAgo: 600, genres: DRAMA });
    const kept = await addRecording({ name: 'アニメ', endedMinutesAgo: 30, genres: ANIME });
    const picked = await addRecording({ name: '旅の情報', endedMinutesAgo: 60, genres: INFO });
    await addRecording({ name: '映画', endedMinutesAgo: 90, genres: [{ lv1: 6 }] });
    const logo = await checkingLogo(source, {
      attempt: 4,
      checkRun: {
        mode: 'recheck',
        replacements: 0,
        target: { recorder: RECORDER, recordId: picked.recordId },
      },
    });
    await world.db
      .update(cmLogos)
      .set({
        checks: [
          check({ recordId: source.recordId, source: true, matchRate: 0.83 }),
          check({ recordId: kept.recordId, matchRate: 0.8 }),
        ],
      })
      .where(eq(cmLogos.id, logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'recheck' })).toBe(
      'queued',
    );
    const [job] = await queued();
    expect(job).toMatchObject({ kind: 'logo-check', attempt: 5, progressBase: 2 });
    if (job?.kind !== 'logo-check') return;
    expect(job.targets.map((t) => [t.recordId, t.source])).toEqual([[picked.recordId, false]]);

    expect(
      await registerFinal(
        logo.id,
        5,
        check({ recordId: picked.recordId, matchRate: 0, segments: [] }),
      ),
    ).toBe('caution');
    expect(await logoRow(logo.id)).toMatchObject({ status: 'ready', verdict: 'caution' });
    expect((await queued()).filter((j) => j.attempt > 5)).toEqual([]);
  });

  it('入れ替える録画が使えなくなっていれば、確かめられなかった1本として結果に戻す', async () => {
    const source = await addRecording({ name: '暗闇の剣士', endedMinutesAgo: 600, genres: DRAMA });
    const kept = await addRecording({ name: 'アニメ', endedMinutesAgo: 30, genres: ANIME });
    const kept2 = await addRecording({ name: '映画', endedMinutesAgo: 45, genres: [{ lv1: 6 }] });
    const gone = await addRecording({ name: '旅の情報', endedMinutesAgo: 60, genres: INFO });
    await world.db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(eq(programMedia.programId, gone.programId));
    const logo = await checkingLogo(source, {
      attempt: 1,
      checkRun: {
        mode: 'recheck',
        replacements: 0,
        target: { recorder: RECORDER, recordId: gone.recordId },
      },
    });
    await world.db
      .update(cmLogos)
      .set({
        checks: [
          check({ recordId: source.recordId, source: true, matchRate: 0.83 }),
          check({ recordId: kept.recordId, matchRate: 0.8 }),
          check({ recordId: kept2.recordId, matchRate: 0.79 }),
        ],
      })
      .where(eq(cmLogos.id, logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'recheck' })).toBe(
      'record_gone',
    );
    const row = await logoRow(logo.id);
    expect(row).toMatchObject({ status: 'ready', verdict: 'good' });
    expect((row?.checks as CmCheck[]).at(-1)).toMatchObject({
      recordId: gone.recordId,
      error: 'record_gone',
    });
    expect(await queued()).toEqual([]);
  });
});

describe('確かめ中のまま止まったロゴの片づけ（§4.7）', () => {
  /** 確かめ中（attempt 3）で、updated_atがminutesAgo分前のロゴ */
  async function stalledLogo(minutesAgo: number, checks: CmCheck[]) {
    const source = await addRecording({ name: '暗闇の剣士', endedMinutesAgo: 600 });
    const logo = await addLogo(source);
    await world.db
      .update(cmLogos)
      .set({
        status: 'checking',
        frameWidth: 1920,
        frameHeight: 1080,
        params: { attempt: 3, checkRun: { mode: 'initial', replacements: 0 } },
        checks,
        updatedAt: new Date(NOW.getTime() - minutesAgo * MIN),
      })
      .where(eq(cmLogos.id, logo.id));
    return { logo, source };
  }

  const addCheckJob = (logoId: number, attempt: number) =>
    // 片づけは中身を見ない（番号と状態だけ）ので、ペイロードは最小のものを置く
    world.queues.cmLogo.add('logo-check', { kind: 'logo-check' } as unknown as CmLogoPayload, {
      jobId: jobIds.cmLogo(logoId, 'logo-check', attempt),
      delay: 60 * MIN,
    });

  it('確かめの仕事がないまま一定時間たっていれば、今ある結果で判定して終わらせる', async () => {
    const { logo, source } = await stalledLogo(CM_LOGO_CHECK_STALL_MS / MIN + 1, []);
    await world.db
      .update(cmLogos)
      .set({
        checks: [
          check({ recordId: source.recordId, source: true, matchRate: 0.85 }),
          check({ recordId: source.recordId + 1, matchRate: 0.8 }),
        ],
        updatedAt: new Date(NOW.getTime() - 31 * MIN),
      })
      .where(eq(cmLogos.id, logo.id));
    expect(await sweepStalledCmLogoChecks(deps())).toBe(1);
    // 別の録画が足りないので「使えます」にはならない
    expect(await logoRow(logo.id)).toMatchObject({ status: 'ready', verdict: 'caution' });
    // 終わったロゴは、2度目の片づけでは触らない
    expect(await sweepStalledCmLogoChecks(deps())).toBe(0);
  });

  it('確かめられた録画が1本もなければ失敗にする（利用者が確かめ直せる）', async () => {
    const { logo } = await stalledLogo(CM_LOGO_CHECK_STALL_MS / MIN + 1, []);
    expect(await sweepStalledCmLogoChecks(deps())).toBe(1);
    expect(await logoRow(logo.id)).toMatchObject({
      status: 'failed',
      verdict: null,
      error: 'tool_failed',
    });
  });

  it('今の番号の確かめの仕事が待っている・動いているなら、時間がたっていても触らない', async () => {
    const { logo } = await stalledLogo(120, []);
    await addCheckJob(logo.id, 3);
    expect(await sweepStalledCmLogoChecks(deps())).toBe(0);
    expect(await logoRow(logo.id)).toMatchObject({ status: 'checking' });
    // 古い番号の仕事だけが残っていても、今の番号の仕事ではない
    await world.queues.cmLogo.obliterate({ force: true });
    await addCheckJob(logo.id, 2);
    expect(await sweepStalledCmLogoChecks(deps())).toBe(1);
  });

  it('時間がたっていない（結果の登録や依頼の直後）ロゴと、確かめ中でないロゴは触らない', async () => {
    const recent = await stalledLogo(10, []);
    expect(await sweepStalledCmLogoChecks(deps())).toBe(0);
    expect(await logoRow(recent.logo.id)).toMatchObject({ status: 'checking' });
    await world.db
      .update(cmLogos)
      .set({ status: 'ready', verdict: 'good', updatedAt: new Date(NOW.getTime() - 120 * MIN) })
      .where(eq(cmLogos.id, recent.logo.id));
    expect(await sweepStalledCmLogoChecks(deps())).toBe(0);
    expect(await logoRow(recent.logo.id)).toMatchObject({ status: 'ready', verdict: 'good' });
  });
});

describe('録画が読めなくなって足りない確かめのやり直し（§4.25）', () => {
  const gone = (recordId: number) =>
    check({ recordId, matchRate: 0, durationMs: 0, segments: [], error: 'record_gone' });

  /** 結果の確認（ready）で、解析に使った録画と読めた別の録画1本、読めなくなった2本のロゴ */
  async function readyLogo(params: Record<string, unknown> = {}) {
    const source = await addRecording({ name: '暗闇の剣士', endedMinutesAgo: 600 });
    const kept = await addRecording({ name: '朝のニュース', endedMinutesAgo: 480 });
    const logo = await addLogo(source);
    await world.db
      .update(cmLogos)
      .set({
        status: 'ready',
        verdict: 'caution',
        frameWidth: 1920,
        frameHeight: 1080,
        lgd: Buffer.from('lgd'),
        lgdSha256: createHash('sha256').update('lgd').digest('hex'),
        params: { attempt: 4, checkRun: { mode: 'initial', replacements: 2 }, ...params },
        checks: [
          check({ recordId: source.recordId, source: true, matchRate: 0.8 }),
          check({ recordId: kept.recordId, matchRate: 0.75 }),
          gone(900001),
          gone(900002),
        ],
      })
      .where(eq(cmLogos.id, logo.id));
    return { logo, source, kept };
  }

  it('読めなくなった録画を結果から外し、読める録画を選び直して確かめ中に戻す', async () => {
    const { logo, source, kept } = await readyLogo();
    const fresh = await addRecording({ name: '夜の映画', endedMinutesAgo: 300 });
    expect(await retryLostCmLogoChecks(deps())).toBe(1);
    const row = await logoRow(logo.id);
    expect(row).toMatchObject({ status: 'checking', verdict: null });
    expect(row?.params).toMatchObject({ attempt: 5, checkRetries: 1 });
    expect((row?.checks as CmCheck[]).map((c) => c.recordId)).toEqual([
      source.recordId,
      kept.recordId,
    ]);
    const [job] = await queued();
    expect(job).toMatchObject({ kind: 'logo-check', attempt: 5, progressBase: 2 });
    // 足りない1本だけ。確かめ済みの録画は選ばない
    expect(job?.kind === 'logo-check' ? job.targets.map((t) => t.recordId) : []).toEqual([
      fresh.recordId,
    ]);
  });

  it('全録から外した局の録画（detached）からも選び直せる', async () => {
    const { logo } = await readyLogo();
    const old = await addRecording({ name: '夜の映画', endedMinutesAgo: 300 });
    await world.db
      .update(programMedia)
      .set({
        status: 'detached',
        path: '/ring/orphan/a.ts',
        dataPath: '/ring/orphan/a.json',
        expiresAt: new Date(NOW.getTime() + 600 * MIN),
        estimatedOverwriteAt: new Date(NOW.getTime() - 5 * 60 * MIN),
      })
      .where(eq(programMedia.programId, old.programId));
    expect(await retryLostCmLogoChecks(deps())).toBe(1);
    const [job] = await queued();
    expect(job?.kind === 'logo-check' ? job.targets : []).toMatchObject([
      { recordId: old.recordId, detached: true, ring: { tsFile: '/ring/orphan/a.ts' } },
    ]);
    expect((await logoRow(logo.id))?.status).toBe('checking');
  });

  it('「残す」でコピーした放送画質（copied）も、コピーのファイルを添えて選べる', async () => {
    const { logo } = await readyLogo();
    const old = await addRecording({ name: '夜の映画', endedMinutesAgo: 300 });
    await world.db
      .update(programMedia)
      .set({
        status: 'copied',
        path: '/archive/server1/broadcast/a.ts',
        estimatedOverwriteAt: new Date(NOW.getTime() - 5 * 60 * MIN),
      })
      .where(eq(programMedia.programId, old.programId));
    expect(await retryLostCmLogoChecks(deps())).toBe(1);
    const [job] = await queued();
    expect(job?.kind === 'logo-check' ? job.targets : []).toMatchObject([
      { recordId: old.recordId, archive: { path: '/archive/server1/broadcast/a.ts' } },
    ]);
    expect((await logoRow(logo.id))?.status).toBe('checking');
  });

  it('やり直しは2回まで。上限に届いたロゴは触らない', async () => {
    const { logo } = await readyLogo({ checkRetries: 2 });
    await addRecording({ name: '夜の映画', endedMinutesAgo: 300 });
    expect(await retryLostCmLogoChecks(deps())).toBe(0);
    expect(await logoRow(logo.id)).toMatchObject({ status: 'ready', verdict: 'caution' });
    expect(await queued()).toEqual([]);
  });

  it('選べる録画がなければ、回数を使い切って今の結果のままにする', async () => {
    const { logo } = await readyLogo();
    expect(await retryLostCmLogoChecks(deps())).toBe(0);
    const row = await logoRow(logo.id);
    expect(row).toMatchObject({ status: 'ready', verdict: 'caution' });
    expect(row?.params).toMatchObject({ checkRetries: 2 });
    expect((row?.checks as CmCheck[]).length).toBe(4);
  });

  it('「使う」にしたロゴには触れない', async () => {
    const { logo } = await readyLogo();
    await addRecording({ name: '夜の映画', endedMinutesAgo: 300 });
    await world.db
      .update(cmLogos)
      .set({ status: 'active', activatedAt: NOW })
      .where(eq(cmLogos.id, logo.id));
    expect(await retryLostCmLogoChecks(deps())).toBe(0);
    expect(await logoRow(logo.id)).toMatchObject({ status: 'active' });
    expect(await queued()).toEqual([]);
  });

  it('利用者が1本を入れ替えたロゴ（確かめ直しの回、外した録画の控え）には触れない', async () => {
    await addRecording({ name: '夜の映画', endedMinutesAgo: 300 });
    const swapped = await readyLogo({ checkRun: { mode: 'recheck', replacements: 0 } });
    expect(await retryLostCmLogoChecks(deps())).toBe(0);
    await world.db
      .update(cmLogos)
      .set({
        params: {
          attempt: 4,
          checkRun: { mode: 'initial', replacements: 0 },
          checkExcluded: [{ recorder: RECORDER, recordId: 123 }],
        },
      })
      .where(eq(cmLogos.id, swapped.logo.id));
    expect(await retryLostCmLogoChecks(deps())).toBe(0);
    expect(await logoRow(swapped.logo.id)).toMatchObject({ status: 'ready', verdict: 'caution' });
    expect(await queued()).toEqual([]);
  });

  it('別の録画が足りて「使えます」になっているロゴは、読めなくなった録画が残っていても触れない', async () => {
    const good = await readyLogo();
    const extra = await addRecording({ name: '午後の旅', endedMinutesAgo: 400 });
    await addRecording({ name: '夜の映画', endedMinutesAgo: 300 });
    await world.db
      .update(cmLogos)
      .set({
        verdict: 'good',
        checks: [
          check({ recordId: good.source.recordId, source: true, matchRate: 0.8 }),
          check({ recordId: good.kept.recordId, matchRate: 0.75 }),
          check({ recordId: extra.recordId, matchRate: 0.8 }),
          gone(900001),
        ],
      })
      .where(eq(cmLogos.id, good.logo.id));
    expect(await retryLostCmLogoChecks(deps())).toBe(0);
    expect(await logoRow(good.logo.id)).toMatchObject({ status: 'ready', verdict: 'good' });
    expect(await queued()).toEqual([]);
  });
});

describe('ロゴの元の録画を録画の番号で指す（§4.28）', () => {
  const LGD = Buffer.from('<logo data file ver0.1>recording-id');
  const SHA = createHash('sha256').update(LGD).digest('hex');

  /** 録画の番号つきの全録の録画（addRecordingの行に、録画の行を結ぶ） */
  async function addTimeshift(options: Parameters<typeof addRecording>[0]) {
    const made = await addRecording(options);
    const recordingId = await ensureTimeshiftRecording(world.db, {
      programId: made.programId,
      recorder: RECORDER,
      recordId: made.recordId,
      recordedFrom: null,
    });
    await world.db
      .update(programMedia)
      .set({ recordingId })
      .where(eq(programMedia.programId, made.programId));
    return { ...made, recordingId };
  }

  /** 予約で録ったDR（放送画質がrecorded。ファイルが元、記録の番号はない） */
  async function addReserved(name: string, endedMinutesAgo: number, durationMinutes = 30) {
    sequence += 1;
    const duration = durationMinutes * MIN;
    const recordedTo = new Date(NOW.getTime() - endedMinutesAgo * MIN);
    const recordedFrom = new Date(recordedTo.getTime() - duration);
    const programId = 327380104090000 + sequence;
    await world.db.insert(programs).overridingSystemValue().values({
      id: programId,
      mirakcProgramId: programId,
      channelId: world.channelId,
      eventId: sequence,
      startAt: recordedFrom,
      endAt: recordedTo,
      durationMs: duration,
      name,
    });
    const [recording] = await world.db
      .insert(recordings)
      .values({ programId, origin: 'reservation', recordedFrom })
      .returning({ id: recordings.id });
    if (recording === undefined) throw new Error('録画の行を作れなかった');
    await world.db.insert(programMedia).values({
      programId,
      recordingId: recording.id,
      kind: 'broadcast',
      status: 'recorded',
      path: `/archive/reserved/${programId}.ts`,
      recordedFrom,
      recordedTo,
      durationMs: duration,
      sizeBytes: 2_000_000_000,
    });
    return { programId, recordingId: recording.id, path: `/archive/reserved/${programId}.ts` };
  }

  /** 録画の番号だけで元の録画を指すロゴ（予約で録った録画から作ったロゴ。記録の番号はない） */
  async function addRecordingLogo(
    source: { programId: number; recordingId: number },
    status: 'draft' | 'scanning' | 'checking' | 'active' = 'draft',
  ) {
    const [logo] = await world.db
      .insert(cmLogos)
      .values({
        channelId: world.channelId,
        version: 1,
        status,
        sourceRecordingId: source.recordingId,
        sourceProgramId: source.programId,
        frameWidth: 1440,
        frameHeight: 1080,
        rectX: 1310,
        rectY: 70,
        rectW: 110,
        rectH: 46,
        lgd: status === 'active' || status === 'checking' ? LGD : null,
        lgdSha256: status === 'active' || status === 'checking' ? SHA : null,
      })
      .returning();
    if (logo === undefined) throw new Error('ロゴの行を作れなかった');
    return logo;
  }

  const reservedCheck = (recordingId: number, over: Partial<CmCheck> = {}): CmCheck => ({
    recordingId,
    programId: null,
    source: false,
    matchRate: 0.8,
    durationMs: 30 * MIN,
    originPts: 123,
    segments: [{ startMs: 600_000, endMs: 660_000, thumbs: [] }],
    metrics: {},
    ...over,
  });

  it('予約で録ったDRから作ったロゴ：場面と解析の依頼に、ファイルを録画の番号つきで渡す', async () => {
    const source = await addReserved('ドラマ', 90);
    const logo = await addRecordingLogo(source);

    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'frames' })).toBe(
      'queued',
    );
    const [frames] = await queuedFrames();
    if (frames?.kind !== 'logo-frames') throw new Error('場面を積んでいない');
    expect(frames.source).toEqual({
      recordingId: source.recordingId,
      programId: source.programId,
      expectedSizeBytes: 2_000_000_000,
      durationMs: 30 * MIN,
      file: { path: source.path },
    });

    await world.db.update(cmLogos).set({ status: 'scanning' }).where(eq(cmLogos.id, logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'scan' })).toBe('queued');
    const [scan] = await queued();
    expect(scan).toMatchObject({
      kind: 'logo-scan',
      source: { recordingId: source.recordingId, file: { path: source.path } },
    });
  });

  it('DRのファイルがなくなっていれば（削除）、場面を出さずに理由を残す', async () => {
    const source = await addReserved('ドラマ', 90);
    const logo = await addRecordingLogo(source);
    await world.db.update(programMedia).set({ deletedAt: NOW });
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'frames' })).toBe(
      'record_gone',
    );
    expect(await queuedFrames()).toEqual([]);
  });

  it('解析のあとの確かめ：予約で録ったDRも全録の録画も選び、解析に使った録画は先頭、重ねずに置き換える', async () => {
    const source = await addReserved('ドラマ', 90);
    const reservedOther = await addReserved('バラエティ', 30);
    const timeshift = await addTimeshift({ name: 'アニメ', endedMinutesAgo: 60 });
    // 短い録画は選ばない
    await addReserved('短い番組', 20, 10);
    const logo = await addRecordingLogo(source, 'scanning');
    await world.db
      .update(cmLogos)
      .set({ params: { attempt: 1 } })
      .where(eq(cmLogos.id, logo.id));
    await world.redis.set(redisKeys.cmLogoLgd(logo.id), LGD);

    expect(
      await handle({
        kind: 'register-cm-scan',
        logoId: logo.id,
        attempt: 1,
        lgdSha256: SHA,
        preview: 'logo-a1.png',
        stats: {
          scenes: 3600,
          uniformScenes: 900,
          overlapScenes: 700,
          validPixels: 1200,
          meanOpacity: 0.3,
          backgroundThreshold: 12,
          cpuSec: 30,
          elapsedSec: 120,
        },
      }),
    ).toBe('registered');
    const job = (await queued()).find((j) => j.kind === 'logo-check');
    if (job?.kind !== 'logo-check') throw new Error('確かめを積んでいない');
    expect(job.targets.map((t) => [t.recordingId, t.source, t.file?.path ?? t.recorder])).toEqual([
      [source.recordingId, true, source.path],
      // 新しいものを先に（どちらもジャンルなし）
      [reservedOther.recordingId, false, reservedOther.path],
      [timeshift.recordingId, false, RECORDER],
    ]);
    // ファイルから読む録画には、全録の記録の番号を添えない
    expect(job.targets[0]).not.toHaveProperty('recorder');

    // 録画の番号だけの結果を登録し、最後の1本で判定する。同じ録画の結果は重ねず、置き換える
    const register = (recordingId: number, matchRate: number, final: boolean, isSource = false) =>
      handle({
        kind: 'register-cm-check',
        logoId: logo.id,
        attempt: 1,
        check: reservedCheck(recordingId, { matchRate, source: isSource }),
        final,
      });
    expect(await register(source.recordingId, 0.82, false, true)).toBe('partial');
    expect(await register(reservedOther.recordingId, 0.5, false)).toBe('partial');
    expect(await register(reservedOther.recordingId, 0.78, false)).toBe('partial');
    expect(await register(timeshift.recordingId, 0.8, true)).toBe('good');
    const done = await logoRow(logo.id);
    expect(done).toMatchObject({ status: 'ready', verdict: 'good' });
    expect((done?.checks as CmCheck[]).map((c) => [c.recordingId, c.matchRate])).toEqual([
      [source.recordingId, 0.82],
      [reservedOther.recordingId, 0.78],
      [timeshift.recordingId, 0.8],
    ]);
  });

  it('全録の録画から作ったロゴ（録画の番号と記録の番号の両方）も、これまでどおり記録を読む', async () => {
    const source = await addTimeshift({ name: 'アニメ', endedMinutesAgo: 60 });
    const [logo] = await world.db
      .insert(cmLogos)
      .values({
        channelId: world.channelId,
        version: 1,
        status: 'draft',
        sourceRecordingId: source.recordingId,
        sourceProgramId: source.programId,
      })
      .returning();
    if (logo === undefined) throw new Error('準備');
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'frames' })).toBe(
      'queued',
    );
    const [frames] = await queuedFrames();
    expect(frames).toMatchObject({
      source: { recordingId: source.recordingId, recorder: RECORDER, recordId: source.recordId },
    });
    expect(frames).not.toHaveProperty('source.file');
  });

  it('入れ替えの確かめ：録画の番号で指した予約で録ったDRを、ファイルから確かめる', async () => {
    const source = await addTimeshift({ name: 'アニメ', endedMinutesAgo: 120 });
    const target = await addReserved('ドラマ', 60);
    const logo = await addRecordingLogo(
      { programId: source.programId, recordingId: source.recordingId },
      'checking',
    );
    await world.db
      .update(cmLogos)
      .set({
        status: 'checking',
        verdict: null,
        checks: [reservedCheck(source.recordingId, { source: true })],
        params: {
          attempt: 3,
          checkRun: {
            mode: 'recheck',
            replacements: 0,
            target: { recordingId: target.recordingId },
          },
        },
      })
      .where(eq(cmLogos.id, logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'recheck' })).toBe(
      'queued',
    );
    const [job] = await queued();
    expect(job?.kind === 'logo-check' ? job.targets : []).toMatchObject([
      { recordingId: target.recordingId, file: { path: target.path }, source: false },
    ]);
  });

  it('入れ替える録画が消えていれば、確かめられなかった1本として結果に戻す', async () => {
    const source = await addTimeshift({ name: 'アニメ', endedMinutesAgo: 120 });
    const target = await addReserved('ドラマ', 60);
    await world.db
      .update(programMedia)
      .set({ deletedAt: NOW })
      .where(eq(programMedia.recordingId, target.recordingId));
    const logo = await addRecordingLogo(
      { programId: source.programId, recordingId: source.recordingId },
      'checking',
    );
    await world.db
      .update(cmLogos)
      .set({
        status: 'checking',
        checks: [reservedCheck(source.recordingId, { source: true })],
        params: {
          attempt: 3,
          checkRun: {
            mode: 'recheck',
            replacements: 0,
            target: { recordingId: target.recordingId },
          },
        },
      })
      .where(eq(cmLogos.id, logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'recheck' })).toBe(
      'record_gone',
    );
    const row = await logoRow(logo.id);
    expect(row?.status).toBe('ready');
    expect((row?.checks as CmCheck[]).map((c) => [c.recordingId, c.error ?? null])).toEqual([
      [source.recordingId, null],
      [target.recordingId, 'record_gone'],
    ]);
  });

  it('ロゴを使い始めると、予約で録ったDRの確かめを、記録の番号なしでCM解析の結果に登録する', async () => {
    const source = await addReserved('ドラマ', 90);
    const logo = await addRecordingLogo(source, 'active');
    await world.db
      .update(cmLogos)
      .set({
        activatedAt: NOW,
        checks: [reservedCheck(source.recordingId, { source: true, playOriginPts: 54_000 })],
      })
      .where(eq(cmLogos.id, logo.id));
    expect(await handle({ kind: 'request-cm-logo', logoId: logo.id, step: 'publish' })).toBe(
      'published',
    );
    const rows = await world.db
      .select()
      .from(cmAnalyses)
      .where(eq(cmAnalyses.recordingId, source.recordingId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'done',
      originPts: 123,
    });
    const [media] = await world.db
      .select()
      .from(programMedia)
      .where(eq(programMedia.recordingId, source.recordingId));
    expect(media?.playOriginPts).toBe(54_000);
  });
});
