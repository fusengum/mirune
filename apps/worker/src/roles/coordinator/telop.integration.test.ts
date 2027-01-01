import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  captionLines,
  cmAnalyses,
  cmLogos,
  programMedia,
  programs,
  readTelopSettings,
  recordingTelops,
  writeSetting,
} from '@mirune/shared/db';
import { TELOP_METHOD_VERSION, TELOP_QUEUE_LIMIT } from '@mirune/shared/domain';
import {
  type RegistryPayload,
  jobIds,
  redisKeys,
  telopOcrPayloadSchema,
} from '@mirune/shared/queue';
import { type World, startWorld } from '../../testing/world';
import { telopsRequeue, telopsSet, telopsStatus } from '../../cli/telops-commands';
import {
  enqueueTelops,
  registerTelop,
  registerTelopProgress,
  sweepTelops,
  syncTelops,
} from './telop';

/*
 * テロップの読み取りの投入・登録・片づけ（coordinator）の結合テスト：本物のPostgres・Redis。encoderは動かさず、
 * telop-ocrキューに積まれたペイロードと、recording_telops・caption_linesの移り変わりを見る
 * （docs/design/transcript-search.md §8.3、§8.5、§8.6）。
 */

let world: World;
const NOW = new Date('2026-12-01T12:00:00+09:00');
const MIN = 60_000;
const NEWS = { lv1: 0x0, lv2: 0x0 };
const VARIETY = { lv1: 0x5, lv2: 0x0 };
const INFO = { lv1: 0x2, lv2: 0x0 };
const SHOPPING = { lv1: 0x2, lv2: 0x4 };
const LGD = Buffer.from('<logo data file ver0.1>mirune');
const SHA = createHash('sha256').update(LGD).digest('hex');

/** テロップを受けるencoderがいる状態にする */
const readyEncoder = (state = 'ready') =>
  world.redis.set(
    redisKeys.workerTelop('enc'),
    JSON.stringify({ state, provider: 'cuda', at: NOW.getTime() }),
    'EX',
    60,
  );

beforeAll(async () => {
  world = await startWorld();
}, 120_000);

afterAll(async () => {
  await world.stop();
});

beforeEach(async () => {
  await world.reset();
  await readyEncoder();
});

const deps = () => world.deps({ now: () => NOW });
let sequence = 0;

/** 変換済み（ready）を1本作る。放送は作った順に古くなる */
async function addConverted(genres: { lv1: number; lv2: number }[] = [VARIETY]) {
  sequence += 1;
  const fixture = await world.addConverted({
    recordedFrom: new Date(NOW.getTime() - (10 + sequence) * 60 * MIN),
  });
  await world.db.update(programs).set({ genres }).where(eq(programs.id, fixture.programId));
  const [media] = await world.db
    .select({ recordingId: programMedia.recordingId })
    .from(programMedia)
    .where(eq(programMedia.id, fixture.mediaId));
  return { ...fixture, recordingId: media?.recordingId ?? 0 };
}

let logoVersion = 0;
async function addLogo(status: 'active' | 'retired' = 'active') {
  logoVersion += 1;
  const [logo] = await world.db
    .insert(cmLogos)
    .values({
      channelId: world.channelId,
      version: logoVersion,
      status,
      verdict: 'good',
      frameWidth: 1440,
      frameHeight: 1080,
      lgd: LGD,
      lgdSha256: SHA,
      checks: [],
      activatedAt: new Date(NOW.getTime() - logoVersion * MIN),
    })
    .returning();
  if (logo === undefined) throw new Error('ロゴの行を作れなかった');
  return logo;
}

const addAnalysis = async (
  recordingId: number,
  logoId: number,
  status: 'queued' | 'running' | 'done',
  segments: { startMs: number; endMs: number }[] = [],
) =>
  world.db.insert(cmAnalyses).values({
    recordingId,
    logoId,
    status,
    methodVersion: 1,
    originPts: status === 'done' ? 900_000 : null,
    segments: status === 'done' ? segments : null,
  });

const queuedPayloads = async () =>
  (await world.queues.telopOcr.getJobs(['waiting', 'prioritized', 'delayed'])).map((job) =>
    telopOcrPayloadSchema.parse(job.data),
  );

const telopOf = async (recordingId: number) =>
  (
    await world.db
      .select()
      .from(recordingTelops)
      .where(eq(recordingTelops.recordingId, recordingId))
  )[0];

const linesOf = (recordingId: number, source: 'caption' | 'audio' | 'telop') =>
  world.db
    .select({ startMs: captionLines.startMs, text: captionLines.text })
    .from(captionLines)
    .where(and(eq(captionLines.recordingId, recordingId), eq(captionLines.source, source)))
    .orderBy(captionLines.startMs);

const backlog = async () => {
  const raw = await world.redis.get(redisKeys.telopsBacklog);
  return raw === null ? null : (JSON.parse(raw) as { count: number }).count;
};

type RegisterPayload = Extract<RegistryPayload, { kind: 'register-telop' }>;
const registerPayload = (over: Partial<RegisterPayload> & Pick<RegisterPayload, 'recordingId'>) =>
  ({
    kind: 'register-telop',
    attempt: 0,
    mediaId: 1,
    outcome: 'done',
    originPts: 900_000,
    lines: [],
    metrics: {},
    ...over,
  }) satisfies RegisterPayload;

/** 文字起こしのキューに1件置く（動かすWorkerはいないので、待ちのまま残る） */
const addTranscribeJob = () =>
  world.queues.transcribe.add('transcribe', {} as never, { jobId: 'transcribe-1-0' });

describe('積む条件', () => {
  it('変換済みを積む。cmはCM解析がなければnull。2回目は積まない', async () => {
    const converted = await addConverted();
    expect(await enqueueTelops(deps())).toBe(1);
    const [payload] = await queuedPayloads();
    expect(payload).toMatchObject({
      recordingId: converted.recordingId,
      attempt: 0,
      mediaId: converted.mediaId,
      file: { storageId: world.archiveId, path: converted.path },
      cm: null,
    });
    expect(await telopOf(converted.recordingId)).toMatchObject({
      status: 'queued',
      methodVersion: TELOP_METHOD_VERSION,
    });
    expect(await enqueueTelops(deps())).toBe(0);
  });

  it('放送が新しい順に、待ちは2件まで。待ちが減れば続きを積む', async () => {
    const ids: number[] = [];
    for (let i = 0; i < TELOP_QUEUE_LIMIT + 1; i += 1) ids.push((await addConverted()).recordingId);
    expect(await enqueueTelops(deps())).toBe(TELOP_QUEUE_LIMIT);
    // 作った順に古くなるので、先に作った新しい2件
    expect((await queuedPayloads()).map((p) => p.recordingId).sort()).toEqual(
      ids.slice(0, TELOP_QUEUE_LIMIT).sort(),
    );
    expect(await backlog()).toBe(TELOP_QUEUE_LIMIT + 1);

    await world.db
      .update(recordingTelops)
      .set({ status: 'done' })
      .where(eq(recordingTelops.recordingId, ids[0] ?? 0));
    expect(await enqueueTelops(deps())).toBe(1);
    expect((await telopOf(ids[TELOP_QUEUE_LIMIT] ?? 0))?.status).toBe('queued');
  });

  it('通販と、選んでいないジャンルは積まない', async () => {
    const shopping = await addConverted([SHOPPING]);
    const news = await addConverted([NEWS]);
    const ok = await addConverted([INFO]);
    expect(await enqueueTelops(deps())).toBe(1);
    expect((await queuedPayloads()).map((p) => p.recordingId)).toEqual([ok.recordingId]);
    expect(await telopOf(shopping.recordingId)).toBeUndefined();
    expect(await telopOf(news.recordingId)).toBeUndefined();
  });

  it('CM解析が待ち・実行中の録画は、終わるまで積まない（待ちの数には入る）。CM解析のない録画は待たない', async () => {
    const logo = await addLogo();
    const pending = await addConverted();
    await addAnalysis(pending.recordingId, logo.id, 'queued');
    const running = await addConverted();
    await addAnalysis(running.recordingId, logo.id, 'running');
    const free = await addConverted();
    expect(await enqueueTelops(deps())).toBe(1);
    expect((await queuedPayloads()).map((p) => p.recordingId)).toEqual([free.recordingId]);
    expect(await backlog()).toBe(3);

    await world.db
      .update(cmAnalyses)
      .set({ status: 'done', originPts: 900_000, segments: [] })
      .where(eq(cmAnalyses.recordingId, pending.recordingId));
    await world.db
      .update(recordingTelops)
      .set({ status: 'done' })
      .where(eq(recordingTelops.recordingId, free.recordingId));
    expect(await enqueueTelops(deps())).toBe(1);
    expect((await telopOf(pending.recordingId))?.status).toBe('queued');
    expect(await telopOf(running.recordingId)).toBeUndefined();
  });

  it('CM解析が済んでいれば、区間をペイロードに持たせる', async () => {
    const logo = await addLogo();
    const r = await addConverted();
    await addAnalysis(r.recordingId, logo.id, 'done', [
      { startMs: 600_000, endMs: 690_000 },
      { startMs: 1_200_000, endMs: 1_260_000 },
    ]);
    await enqueueTelops(deps());
    expect((await queuedPayloads())[0]?.cm).toEqual({
      originPts: 900_000,
      ranges: [
        [600_000, 690_000],
        [1_200_000, 1_260_000],
      ],
    });
  });

  it('文字起こしの待ちがあるときは積まない。空になれば積む', async () => {
    await addConverted();
    await addTranscribeJob();
    expect(await enqueueTelops(deps())).toBe(0);
    expect(await backlog()).toBe(1);
    await world.queues.transcribe.obliterate({ force: true });
    expect(await enqueueTelops(deps())).toBe(1);
  });

  it('テロップを受けるencoder（readyの鍵）がいなければ積まない。待っている数は置く', async () => {
    await addConverted();
    await readyEncoder('downloading');
    expect(await enqueueTelops(deps())).toBe(0);
    expect(await backlog()).toBe(1);
    await world.redis.del(redisKeys.workerTelop('enc'));
    expect(await enqueueTelops(deps())).toBe(0);
    await readyEncoder();
    expect(await enqueueTelops(deps())).toBe(1);
  });

  it('オフなら積まず、待っている数の鍵も消す', async () => {
    await addConverted();
    await enqueueTelops(deps());
    expect(await backlog()).toBe(1);
    await writeSetting(world.db, 'telops.enabled', false);
    await world.db.delete(recordingTelops);
    expect(await enqueueTelops(deps())).toBe(0);
    expect(await backlog()).toBeNull();
  });
});

describe('積み直し', () => {
  it('手順のバージョンが古い録画は、attemptを進めて積み直す（前の行は残す）', async () => {
    const r = await addConverted();
    await world.db
      .insert(recordingTelops)
      .values({ recordingId: r.recordingId, status: 'done', methodVersion: 0, lineCount: 1 });
    await world.db
      .insert(captionLines)
      .values({ recordingId: r.recordingId, source: 'telop', startMs: 0, text: '前の結果' });
    expect(await enqueueTelops(deps())).toBe(1);
    expect(await telopOf(r.recordingId)).toMatchObject({
      status: 'queued',
      attempt: 1,
      methodVersion: TELOP_METHOD_VERSION,
    });
    expect((await queuedPayloads())[0]).toMatchObject({ recordingId: r.recordingId, attempt: 1 });
    expect(await linesOf(r.recordingId, 'telop')).toHaveLength(1);
  });

  it('現在の手順で済んだ録画は積まない', async () => {
    const r = await addConverted();
    await world.db.insert(recordingTelops).values({
      recordingId: r.recordingId,
      status: 'done',
      methodVersion: TELOP_METHOD_VERSION,
    });
    expect(await enqueueTelops(deps())).toBe(0);
    expect(await backlog()).toBe(0);
  });

  it('失敗は、別の実体が使えるようになったときだけ積み直す。ジョブが消えた待ちは猶予のあとで積み直す', async () => {
    const failed = await addConverted();
    await world.db.insert(recordingTelops).values({
      recordingId: failed.recordingId,
      status: 'failed',
      methodVersion: TELOP_METHOD_VERSION,
      sourceMediaId: failed.mediaId,
    });
    expect(await enqueueTelops(deps())).toBe(0);
    await world.db
      .update(recordingTelops)
      .set({ sourceMediaId: null })
      .where(eq(recordingTelops.recordingId, failed.recordingId));
    expect(await enqueueTelops(deps())).toBe(1);

    const lost = await addConverted();
    await world.db.insert(recordingTelops).values({
      recordingId: lost.recordingId,
      status: 'queued',
      methodVersion: TELOP_METHOD_VERSION,
      sourceMediaId: lost.mediaId,
      updatedAt: new Date(NOW.getTime() - 5 * MIN),
    });
    expect(await enqueueTelops(deps())).toBe(0); // 猶予の間
    await world.db
      .update(recordingTelops)
      .set({ updatedAt: new Date(NOW.getTime() - 11 * MIN) })
      .where(eq(recordingTelops.recordingId, lost.recordingId));
    expect(await enqueueTelops(deps())).toBe(1);
    expect(await world.queues.telopOcr.getJob(jobIds.telopOcr(lost.recordingId, 0))).toBeDefined();
    expect(await enqueueTelops(deps())).toBe(0); // 二重に積まない
  });

  it('telops requeue：失敗した録画（または指定した録画）を、次の突き合わせで積み直す', async () => {
    const failed = await addConverted();
    const done = await addConverted();
    for (const [r, status] of [
      [failed, 'failed'],
      [done, 'done'],
    ] as const) {
      await world.db.insert(recordingTelops).values({
        recordingId: r.recordingId,
        status,
        methodVersion: TELOP_METHOD_VERSION,
        sourceMediaId: r.mediaId,
      });
    }
    const out: string[] = [];
    await telopsRequeue({ db: world.db, print: (l) => out.push(l) }, { recordingId: null });
    expect(out[0]).toContain('1本');
    expect(await enqueueTelops(deps())).toBe(1);
    expect((await telopOf(failed.recordingId))?.attempt).toBe(1);

    await telopsRequeue(
      { db: world.db, print: (l) => out.push(l) },
      { recordingId: done.recordingId },
    );
    expect(await enqueueTelops(deps())).toBe(1);
    expect((await telopOf(done.recordingId))?.attempt).toBe(1);
  });
});

describe('登録', () => {
  async function queuedRow() {
    const r = await addConverted();
    await enqueueTelops(deps());
    return r;
  }

  it('テロップの行を入れ直す。字幕・音声の行は触らない。同じ結果を何度届けても同じ', async () => {
    const r = await queuedRow();
    await world.db.insert(captionLines).values([
      { recordingId: r.recordingId, source: 'caption', startMs: 0, text: '字幕' },
      { recordingId: r.recordingId, source: 'audio', startMs: 0, text: '音声' },
    ]);
    const payload = registerPayload({
      recordingId: r.recordingId,
      mediaId: r.mediaId,
      lines: [
        [3000, 'あとのテロップ'],
        [500, 'はじめのテロップ'],
        [900, '   '],
      ],
      metrics: { durationMs: 1_800_000 },
    });
    expect(await registerTelop(deps(), payload)).toBe('registered');
    expect(await linesOf(r.recordingId, 'telop')).toEqual([
      { startMs: 500, text: 'はじめのテロップ' },
      { startMs: 3000, text: 'あとのテロップ' },
    ]);
    expect(await linesOf(r.recordingId, 'caption')).toHaveLength(1);
    expect(await linesOf(r.recordingId, 'audio')).toHaveLength(1);
    expect(await telopOf(r.recordingId)).toMatchObject({
      status: 'done',
      originPts: 900_000,
      lineCount: 2,
      durationMs: 1_800_000,
      progressMs: 0,
    });
    // 再送は捨てる
    expect(await registerTelop(deps(), payload)).toBe('stale');
    expect(await linesOf(r.recordingId, 'telop')).toHaveLength(2);
  });

  it('入れ直しは前のテロップの行を置き換える', async () => {
    const r = await queuedRow();
    await registerTelop(
      deps(),
      registerPayload({ recordingId: r.recordingId, lines: [[0, '前の結果']] }),
    );
    await world.db.update(recordingTelops).set({ methodVersion: 0 });
    await enqueueTelops(deps());
    expect((await telopOf(r.recordingId))?.attempt).toBe(1);
    await registerTelop(
      deps(),
      registerPayload({ recordingId: r.recordingId, attempt: 1, lines: [[100, '新しい結果']] }),
    );
    expect(await linesOf(r.recordingId, 'telop')).toEqual([{ startMs: 100, text: '新しい結果' }]);
  });

  it('OCRが中国の字体などで読んだ字は、日本の字にそろえて書く', async () => {
    const r = await queuedRow();
    await registerTelop(
      deps(),
      registerPayload({
        recordingId: r.recordingId,
        lines: [
          [0, '败北'],
          [100, '好評発壳中'],
        ],
      }),
    );
    expect(await linesOf(r.recordingId, 'telop')).toEqual([
      { startMs: 0, text: '敗北' },
      { startMs: 100, text: '好評発売中' },
    ]);
  });

  it('古いattempt、行がない録画の結果は捨てる。failedは前の結果を残す', async () => {
    const r = await queuedRow();
    expect(
      await registerTelop(deps(), registerPayload({ recordingId: r.recordingId, attempt: 9 })),
    ).toBe('stale');
    expect(await registerTelop(deps(), registerPayload({ recordingId: 99_999 }))).toBe('stale');
    expect(await telopOf(r.recordingId)).toMatchObject({ status: 'queued' });

    await world.db
      .update(recordingTelops)
      .set({ lineCount: 1 })
      .where(eq(recordingTelops.recordingId, r.recordingId));
    await world.db
      .insert(captionLines)
      .values({ recordingId: r.recordingId, source: 'telop', startMs: 0, text: '前の結果' });
    await registerTelop(
      deps(),
      registerPayload({ recordingId: r.recordingId, outcome: 'failed', error: 'こわれた' }),
    );
    expect(await telopOf(r.recordingId)).toMatchObject({
      status: 'failed',
      error: 'こわれた',
      lineCount: 1,
    });
    expect(await linesOf(r.recordingId, 'telop')).toHaveLength(1);
  });

  it('noneはテロップの行を消して行0', async () => {
    const r = await queuedRow();
    await registerTelop(
      deps(),
      registerPayload({ recordingId: r.recordingId, outcome: 'none', lines: [] }),
    );
    expect(await telopOf(r.recordingId)).toMatchObject({ status: 'none', lineCount: 0 });
  });

  it('進みは待ちの行に書く。戻さない。古いattemptと待ちでない行には書かない', async () => {
    const r = await queuedRow();
    const progress = (progressMs: number, attempt = 0) =>
      registerTelopProgress(deps(), {
        kind: 'telop-progress',
        recordingId: r.recordingId,
        attempt,
        progressMs,
      });
    expect(await progress(295_000)).toBe('registered');
    expect(await progress(100_000)).toBe('registered');
    expect((await telopOf(r.recordingId))?.progressMs).toBe(295_000);
    expect(await progress(1, 5)).toBe('stale');
    await registerTelop(deps(), registerPayload({ recordingId: r.recordingId }));
    expect(await progress(500_000)).toBe('stale');
  });
});

describe('片づけ', () => {
  it('オフにすると、待ちのジョブと行を取り下げる。読み取り済みの行とテロップの行は残す。前の結果のある待ちは済みに戻す', async () => {
    const waiting = await addConverted();
    const redo = await addConverted();
    const done = await addConverted();
    await world.db.insert(recordingTelops).values({
      recordingId: done.recordingId,
      status: 'done',
      methodVersion: TELOP_METHOD_VERSION,
      lineCount: 1,
    });
    await enqueueTelops(deps());
    await world.db
      .update(recordingTelops)
      .set({ lineCount: 2 })
      .where(eq(recordingTelops.recordingId, redo.recordingId));
    await world.db
      .insert(captionLines)
      .values({ recordingId: done.recordingId, source: 'telop', startMs: 0, text: '読み取り済み' });

    await writeSetting(world.db, 'telops.enabled', false);
    await syncTelops(deps());
    expect(await telopOf(waiting.recordingId)).toBeUndefined();
    expect(await queuedPayloads()).toEqual([]);
    expect(await telopOf(done.recordingId)).toMatchObject({ status: 'done' });
    expect(await linesOf(done.recordingId, 'telop')).toHaveLength(1);
    expect(await telopOf(redo.recordingId)).toMatchObject({ status: 'done', methodVersion: 0 });

    // オンに戻すと、読み直す録画から積む
    await writeSetting(world.db, 'telops.enabled', true);
    await enqueueTelops(deps());
    expect((await telopOf(redo.recordingId))?.status).toBe('queued');
  });

  it('ジャンルを外すと、待ちの取り下げと、行・テロップの行の削除（字幕・音声の行は残す）。オフでも消す', async () => {
    const variety = await addConverted([VARIETY]);
    const news = await addConverted([INFO]);
    for (const r of [variety, news]) {
      await world.db.insert(recordingTelops).values({
        recordingId: r.recordingId,
        status: 'done',
        methodVersion: TELOP_METHOD_VERSION,
        lineCount: 1,
      });
      await world.db.insert(captionLines).values([
        { recordingId: r.recordingId, source: 'telop', startMs: 0, text: 'テロップ' },
        { recordingId: r.recordingId, source: 'audio', startMs: 0, text: '音声' },
        { recordingId: r.recordingId, source: 'caption', startMs: 0, text: '字幕' },
      ]);
    }
    await writeSetting(world.db, 'telops.genres', [5]);
    await writeSetting(world.db, 'telops.enabled', false);
    expect(await sweepTelops(deps())).toBe(1);
    expect(await telopOf(news.recordingId)).toBeUndefined();
    expect(await linesOf(news.recordingId, 'telop')).toEqual([]);
    expect(await linesOf(news.recordingId, 'audio')).toHaveLength(1);
    expect(await linesOf(news.recordingId, 'caption')).toHaveLength(1);
    expect(await linesOf(variety.recordingId, 'telop')).toHaveLength(1);
  });

  it('ジャンルを外した待ちのジョブも取り下げる', async () => {
    const r = await addConverted([INFO]);
    await enqueueTelops(deps());
    expect(await world.queues.telopOcr.getJob(jobIds.telopOcr(r.recordingId, 0))).toBeDefined();
    await writeSetting(world.db, 'telops.genres', [5]);
    await sweepTelops(deps());
    expect(await world.queues.telopOcr.getJob(jobIds.telopOcr(r.recordingId, 0))).toBeUndefined();
    expect(await telopOf(r.recordingId)).toBeUndefined();
  });
});

describe('管理コマンド', () => {
  it('status：設定、encoder、待ちの数、状態ごとの数、途中の進みを出す。set：設定を書いて合図を出す', async () => {
    const r = await addConverted();
    await enqueueTelops(deps());
    await registerTelopProgress(deps(), {
      kind: 'telop-progress',
      recordingId: r.recordingId,
      attempt: 0,
      progressMs: 295_000,
    });
    const out: string[] = [];
    await telopsStatus({ db: world.db, print: (l) => out.push(l), redis: world.redis });
    const text = out.join('\n');
    expect(text).toContain('テロップの読み取り：オン');
    expect(text).toContain('enc：ready provider=cuda');
    expect(text).toContain('待っている録画：1');
    expect(text).toContain('待ち 1、済み 0、映像なし 0、失敗 0');
    expect(text).toContain(`途中：録画${r.recordingId}`);

    let signalled = 0;
    await telopsSet(
      {
        db: world.db,
        print: () => undefined,
        signalReconcile: () => {
          signalled += 1;
          return Promise.resolve();
        },
      },
      { enabled: false, genres: [15, 5, 99] },
    );
    expect(signalled).toBe(1);
    expect(await readTelopSettings(world.db)).toEqual({ enabled: false, genres: [5, 15] });
  });
});
