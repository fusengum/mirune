import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
  captionLines,
  programMedia,
  programs,
  readTranscriptSettings,
  recordingCaptions,
  recordingTranscripts,
  writeSetting,
} from '@mirune/shared/db';
import {
  CAPTION_METHOD_VERSION,
  TRANSCRIPT_METHOD_VERSION,
  TRANSCRIPT_QUEUE_LIMIT,
} from '@mirune/shared/domain';
import {
  type RegistryPayload,
  jobIds,
  redisKeys,
  transcribePayloadSchema,
} from '@mirune/shared/queue';
import { type World, startWorld } from '../../testing/world';
import {
  transcriptsRequeue,
  transcriptsSet,
  transcriptsStatus,
} from '../../cli/transcripts-commands';
import {
  enqueueTranscribes,
  registerTranscript,
  registerTranscriptProgress,
  sweepTranscribes,
  syncTranscribes,
} from './transcribe';

/*
 * 音声の文字起こしの投入・登録・片づけ（coordinator）の結合テスト：本物のPostgres・Redis。encoderは動かさず、
 * transcribeキューに積まれたペイロードと、recording_transcripts・caption_linesの移り変わりを見る
 * （docs/design/transcript-search.md §7.3〜§7.5、§7.12）。
 */

let world: World;
const NOW = new Date('2026-11-10T12:00:00+09:00');
const MIN = 60_000;
const NEWS = { lv1: 0x0, lv2: 0x0 };
const DRAMA = { lv1: 0x3, lv2: 0x0 };
const SHOPPING = { lv1: 0x2, lv2: 0x4 };

/** 文字起こしを受けるencoderがいる状態にする */
const readyEncoder = (state = 'ready') =>
  world.redis.set(
    redisKeys.workerAsr('enc'),
    JSON.stringify({ configured: true, state, device: 'cuda', at: NOW.getTime() }),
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
  // 字幕の対象にしない（字幕の行がまだない録画も積める）。字幕を待つ試験は、字幕のジャンルを戻す
  await writeSetting(world.db, 'captions.genres', []);
});

const deps = () => world.deps({ now: () => NOW });
let sequence = 0;

/** 変換済み（ready）を1本作る。放送は作った順に古くなる */
async function addConverted(genres: { lv1: number; lv2: number }[] = [DRAMA]) {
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

/** 字幕の取り出しの状態を作る。linesが空なら行のない字幕 */
async function addCaptions(
  recordingId: number,
  status: 'queued' | 'done' | 'none' | 'failed',
  lines: [number, string][] = [],
  attempt = 0,
) {
  await world.db.insert(recordingCaptions).values({
    recordingId,
    status,
    attempt,
    methodVersion: CAPTION_METHOD_VERSION,
    originPts: 900_000,
    lineCount: lines.length,
  });
  if (lines.length > 0) {
    await world.db.insert(captionLines).values(
      lines.map(([startMs, text]) => ({
        recordingId,
        source: 'caption' as const,
        startMs,
        text,
      })),
    );
  }
}

const queuedPayloads = async () =>
  (await world.queues.transcribe.getJobs(['waiting', 'prioritized', 'delayed'])).map((job) =>
    transcribePayloadSchema.parse(job.data),
  );

const transcriptOf = async (recordingId: number) =>
  (
    await world.db
      .select()
      .from(recordingTranscripts)
      .where(eq(recordingTranscripts.recordingId, recordingId))
  )[0];

const audioLinesOf = (recordingId: number) =>
  world.db
    .select({ startMs: captionLines.startMs, text: captionLines.text })
    .from(captionLines)
    .where(and(eq(captionLines.recordingId, recordingId), eq(captionLines.source, 'audio')))
    .orderBy(captionLines.startMs);

const captionLinesOf = (recordingId: number) =>
  world.db
    .select({ text: captionLines.text })
    .from(captionLines)
    .where(and(eq(captionLines.recordingId, recordingId), eq(captionLines.source, 'caption')));

const backlog = async () => {
  const raw = await world.redis.get(redisKeys.transcriptsBacklog);
  return raw === null ? null : (JSON.parse(raw) as { count: number }).count;
};

type RegisterPayload = Extract<RegistryPayload, { kind: 'register-transcript' }>;
const registerPayload = (over: Partial<RegisterPayload> & Pick<RegisterPayload, 'recordingId'>) =>
  ({
    kind: 'register-transcript',
    attempt: 0,
    mediaId: 1,
    outcome: 'done',
    originPts: 900_000,
    captionsAttempt: null,
    lines: [],
    metrics: {},
    ...over,
  }) satisfies RegisterPayload;

describe('積む条件', () => {
  it('変換済みを積む。字幕がなければcaptionsはnull。2回目は積まない', async () => {
    const converted = await addConverted();
    expect(await enqueueTranscribes(deps())).toBe(1);
    const [payload] = await queuedPayloads();
    expect(payload).toMatchObject({
      recordingId: converted.recordingId,
      attempt: 0,
      mediaId: converted.mediaId,
      file: { storageId: world.archiveId, path: converted.path },
      captions: null,
    });
    expect(await transcriptOf(converted.recordingId)).toMatchObject({
      status: 'queued',
      methodVersion: TRANSCRIPT_METHOD_VERSION,
      model: 'large-v3-turbo',
    });
    expect(await enqueueTranscribes(deps())).toBe(0);
  });

  it('字幕の取り出しが決まってから積む。待ちの間と、字幕の対象で行がまだない間は待つ', async () => {
    await world.db.execute(sql`delete from settings where key = 'captions.genres'`);
    const queued = await addConverted();
    await addCaptions(queued.recordingId, 'queued');
    const pending = await addConverted(); // 字幕の対象（既定はすべて）で、行がまだない
    expect(await enqueueTranscribes(deps())).toBe(0);
    expect(await backlog()).toBe(2);

    // 字幕の対象から外せば、行がなくても積む
    await writeSetting(world.db, 'captions.genres', []);
    expect(await enqueueTranscribes(deps())).toBe(1);
    expect((await queuedPayloads())[0]?.recordingId).toBe(pending.recordingId);

    // 字幕がdone・none・failedになれば積む
    await world.db
      .update(recordingCaptions)
      .set({ status: 'failed' })
      .where(eq(recordingCaptions.recordingId, queued.recordingId));
    expect(await enqueueTranscribes(deps())).toBe(1);
  });

  it('字幕があれば、字幕の行と原点をペイロードに持たせる（字幕の行は時刻順）', async () => {
    const converted = await addConverted();
    await addCaptions(
      converted.recordingId,
      'done',
      [
        [2000, 'あとの字幕'],
        [1000, 'はじめの字幕'],
      ],
      3,
    );
    await enqueueTranscribes(deps());
    expect((await queuedPayloads())[0]?.captions).toEqual({
      attempt: 3,
      originPts: 900_000,
      lines: [
        [1000, 'はじめの字幕'],
        [2000, 'あとの字幕'],
      ],
    });
  });

  it('字幕のない録画が先、その中で放送が新しい順。次に字幕のある録画。待ちは4件まで', async () => {
    const withCaption = await addConverted(); // いちばん新しいが字幕あり
    await addCaptions(withCaption.recordingId, 'done', [[0, '字幕']]);
    const plain: number[] = [];
    for (let i = 0; i < TRANSCRIPT_QUEUE_LIMIT + 1; i += 1) {
      plain.push((await addConverted()).recordingId);
    }
    expect(await enqueueTranscribes(deps())).toBe(TRANSCRIPT_QUEUE_LIMIT);
    const ids = (await queuedPayloads()).map((p) => p.recordingId);
    // 字幕のない録画のうち、新しい4件（plainは作った順に古い）
    expect(ids.sort()).toEqual(plain.slice(0, TRANSCRIPT_QUEUE_LIMIT).sort());
    expect(await backlog()).toBe(TRANSCRIPT_QUEUE_LIMIT + 2);

    // 待ちが減れば続きを積む。次は字幕のない残りの1件。字幕のある録画は、そのあと
    await world.db
      .update(recordingTranscripts)
      .set({ status: 'done' })
      .where(eq(recordingTranscripts.recordingId, plain[0] ?? 0));
    expect(await enqueueTranscribes(deps())).toBe(1);
    expect((await transcriptOf(plain[TRANSCRIPT_QUEUE_LIMIT] ?? 0))?.status).toBe('queued');
    expect(await transcriptOf(withCaption.recordingId)).toBeUndefined();
  });

  it('通販の番組と、選んでいないジャンルは積まない', async () => {
    const shopping = await addConverted([SHOPPING]);
    const news = await addConverted([NEWS]);
    const ok = await addConverted();
    await writeSetting(world.db, 'transcripts.genres', [3]);
    expect(await enqueueTranscribes(deps())).toBe(1);
    expect((await queuedPayloads()).map((p) => p.recordingId)).toEqual([ok.recordingId]);
    expect(await transcriptOf(shopping.recordingId)).toBeUndefined();
    expect(await transcriptOf(news.recordingId)).toBeUndefined();
  });

  it('オフなら積まず、待っている数の鍵も消す', async () => {
    await addConverted();
    await enqueueTranscribes(deps());
    expect(await backlog()).toBe(1);
    await writeSetting(world.db, 'transcripts.enabled', false);
    await world.db.delete(recordingTranscripts);
    expect(await enqueueTranscribes(deps())).toBe(0);
    expect(await backlog()).toBeNull();
  });

  it('文字起こしを受けるencoder（readyの鍵）がいなければ積まない。待っている数は置く', async () => {
    await addConverted();
    await readyEncoder('downloading');
    expect(await enqueueTranscribes(deps())).toBe(0);
    expect(await backlog()).toBe(1);
    await world.redis.del(redisKeys.workerAsr('enc'));
    expect(await enqueueTranscribes(deps())).toBe(0);
    await readyEncoder();
    expect(await enqueueTranscribes(deps())).toBe(1);
  });
});

describe('積み直し', () => {
  it('手順のバージョンが古い録画は、attemptを進めて積み直す（前の行は残す）', async () => {
    const r = await addConverted();
    await world.db
      .insert(recordingTranscripts)
      .values({ recordingId: r.recordingId, status: 'done', methodVersion: 0, lineCount: 1 });
    await world.db.insert(captionLines).values({
      recordingId: r.recordingId,
      source: 'audio',
      startMs: 0,
      text: '前の結果',
    });
    expect(await enqueueTranscribes(deps())).toBe(1);
    expect(await transcriptOf(r.recordingId)).toMatchObject({
      status: 'queued',
      attempt: 1,
      methodVersion: TRANSCRIPT_METHOD_VERSION,
    });
    expect((await queuedPayloads())[0]).toMatchObject({ recordingId: r.recordingId, attempt: 1 });
    expect(await audioLinesOf(r.recordingId)).toHaveLength(1);
  });

  it('済んだあとで字幕が変わった（attemptが違う、字幕が足された・消えた）録画は積み直す', async () => {
    const changed = await addConverted();
    await addCaptions(changed.recordingId, 'done', [[0, '字幕']], 2);
    const same = await addConverted();
    await addCaptions(same.recordingId, 'done', [[0, '字幕']], 1);
    const added = await addConverted();
    await addCaptions(added.recordingId, 'done', [[0, '字幕']], 0);
    const removed = await addConverted();
    for (const [r, captionsAttempt] of [
      [changed, 1],
      [same, 1],
      [added, null],
      [removed, 4],
    ] as const) {
      await world.db.insert(recordingTranscripts).values({
        recordingId: r.recordingId,
        status: 'done',
        methodVersion: TRANSCRIPT_METHOD_VERSION,
        captionsAttempt,
      });
    }
    await enqueueTranscribes(deps());
    const ids = (await queuedPayloads()).map((p) => p.recordingId).sort();
    expect(ids).toEqual([changed.recordingId, added.recordingId, removed.recordingId].sort());
    expect((await transcriptOf(same.recordingId))?.status).toBe('done');
  });

  it('失敗は、別の実体が使えるようになったときだけ積み直す。ジョブが消えた待ちは猶予のあとで積み直す', async () => {
    const failed = await addConverted();
    await world.db.insert(recordingTranscripts).values({
      recordingId: failed.recordingId,
      status: 'failed',
      methodVersion: TRANSCRIPT_METHOD_VERSION,
      sourceMediaId: failed.mediaId,
    });
    expect(await enqueueTranscribes(deps())).toBe(0);
    await world.db
      .update(recordingTranscripts)
      .set({ sourceMediaId: null })
      .where(eq(recordingTranscripts.recordingId, failed.recordingId));
    expect(await enqueueTranscribes(deps())).toBe(1);

    const lost = await addConverted();
    await world.db.insert(recordingTranscripts).values({
      recordingId: lost.recordingId,
      status: 'queued',
      methodVersion: TRANSCRIPT_METHOD_VERSION,
      sourceMediaId: lost.mediaId,
      updatedAt: new Date(NOW.getTime() - 5 * MIN),
    });
    expect(await enqueueTranscribes(deps())).toBe(0); // 猶予の間
    await world.db
      .update(recordingTranscripts)
      .set({ updatedAt: new Date(NOW.getTime() - 11 * MIN) })
      .where(eq(recordingTranscripts.recordingId, lost.recordingId));
    expect(await enqueueTranscribes(deps())).toBe(1);
    expect(
      await world.queues.transcribe.getJob(jobIds.transcribe(lost.recordingId, 0)),
    ).toBeDefined();
    expect(await enqueueTranscribes(deps())).toBe(0); // 二重に積まない
  });

  it('transcripts requeue：失敗した録画（または指定した録画）を、次の突き合わせで積み直す', async () => {
    const failed = await addConverted();
    const done = await addConverted();
    for (const [r, status] of [
      [failed, 'failed'],
      [done, 'done'],
    ] as const) {
      await world.db.insert(recordingTranscripts).values({
        recordingId: r.recordingId,
        status,
        methodVersion: TRANSCRIPT_METHOD_VERSION,
        sourceMediaId: r.mediaId,
      });
    }
    const out: string[] = [];
    await transcriptsRequeue({ db: world.db, print: (l) => out.push(l) }, { recordingId: null });
    expect(out[0]).toContain('1本');
    expect(await enqueueTranscribes(deps())).toBe(1);
    expect((await transcriptOf(failed.recordingId))?.attempt).toBe(1);

    await transcriptsRequeue(
      { db: world.db, print: (l) => out.push(l) },
      { recordingId: done.recordingId },
    );
    expect(await enqueueTranscribes(deps())).toBe(1);
    expect((await transcriptOf(done.recordingId))?.attempt).toBe(1);
  });
});

describe('登録', () => {
  async function queuedRow() {
    const r = await addConverted();
    await enqueueTranscribes(deps());
    return r;
  }

  it('音声の行を入れ直す。字幕の行は触らない。同じ結果を何度届けても同じ', async () => {
    const r = await queuedRow();
    await world.db
      .insert(captionLines)
      .values({ recordingId: r.recordingId, source: 'caption', startMs: 0, text: '字幕' });
    const payload = registerPayload({
      recordingId: r.recordingId,
      mediaId: r.mediaId,
      captionsAttempt: 2,
      lines: [
        [3000, 'あとの区間'],
        [500, 'はじめの区間'],
        [900, '   '],
      ],
      metrics: { dropped: 3, durationMs: 1_800_000 },
    });
    expect(await registerTranscript(deps(), payload)).toBe('registered');
    expect(await audioLinesOf(r.recordingId)).toEqual([
      { startMs: 500, text: 'はじめの区間' },
      { startMs: 3000, text: 'あとの区間' },
    ]);
    expect(await captionLinesOf(r.recordingId)).toEqual([{ text: '字幕' }]);
    expect(await transcriptOf(r.recordingId)).toMatchObject({
      status: 'done',
      originPts: 900_000,
      captionsAttempt: 2,
      lineCount: 2,
      droppedCount: 3,
      durationMs: 1_800_000,
      progressMs: 0,
    });
    // 再送は捨てる
    expect(await registerTranscript(deps(), payload)).toBe('stale');
    expect(await audioLinesOf(r.recordingId)).toHaveLength(2);
  });

  it('古いattempt、行がない録画の結果は捨てる。failedは前の結果を残す', async () => {
    const r = await queuedRow();
    expect(
      await registerTranscript(deps(), registerPayload({ recordingId: r.recordingId, attempt: 9 })),
    ).toBe('stale');
    expect(await registerTranscript(deps(), registerPayload({ recordingId: 99_999 }))).toBe(
      'stale',
    );
    expect(await transcriptOf(r.recordingId)).toMatchObject({ status: 'queued' });

    await world.db
      .update(recordingTranscripts)
      .set({ lineCount: 1 })
      .where(eq(recordingTranscripts.recordingId, r.recordingId));
    await world.db
      .insert(captionLines)
      .values({ recordingId: r.recordingId, source: 'audio', startMs: 0, text: '前の結果' });
    await registerTranscript(
      deps(),
      registerPayload({ recordingId: r.recordingId, outcome: 'failed', error: 'こわれた' }),
    );
    expect(await transcriptOf(r.recordingId)).toMatchObject({
      status: 'failed',
      error: 'こわれた',
      lineCount: 1,
    });
    expect(await audioLinesOf(r.recordingId)).toHaveLength(1);
  });

  it('noneは音声の行を消して行0', async () => {
    const r = await queuedRow();
    await registerTranscript(
      deps(),
      registerPayload({ recordingId: r.recordingId, outcome: 'none', lines: [] }),
    );
    expect(await transcriptOf(r.recordingId)).toMatchObject({ status: 'none', lineCount: 0 });
  });

  it('進みは待ちの行に書く。戻さない。古いattemptと待ちでない行には書かない', async () => {
    const r = await queuedRow();
    const progress = (progressMs: number, attempt = 0) =>
      registerTranscriptProgress(deps(), {
        kind: 'transcript-progress',
        recordingId: r.recordingId,
        attempt,
        progressMs,
      });
    expect(await progress(295_000)).toBe('registered');
    expect(await progress(100_000)).toBe('registered');
    expect((await transcriptOf(r.recordingId))?.progressMs).toBe(295_000);
    expect(await progress(1, 5)).toBe('stale');
    await registerTranscript(deps(), registerPayload({ recordingId: r.recordingId }));
    expect(await progress(500_000)).toBe('stale');
  });
});

describe('片づけ', () => {
  it('オフにすると、待ちのジョブと行を取り下げる。起こし済みの行と音声の行は残す。前の結果のある待ちは済みに戻す', async () => {
    const waiting = await addConverted();
    const done = await addConverted();
    const redo = await addConverted();
    await enqueueTranscribes(deps());
    // doneは起こし済み、redoは前の結果のある待ち
    await world.db
      .update(recordingTranscripts)
      .set({ status: 'done', lineCount: 1 })
      .where(eq(recordingTranscripts.recordingId, done.recordingId));
    await world.db
      .update(recordingTranscripts)
      .set({ lineCount: 2 })
      .where(eq(recordingTranscripts.recordingId, redo.recordingId));
    await world.db.insert(captionLines).values({
      recordingId: done.recordingId,
      source: 'audio',
      startMs: 0,
      text: '起こし済み',
    });

    await world.queues.transcribe.remove(jobIds.transcribe(done.recordingId, 0)); // 済んだ録画のジョブは、もうない
    await writeSetting(world.db, 'transcripts.enabled', false);
    await syncTranscribes(deps());
    expect(await transcriptOf(waiting.recordingId)).toBeUndefined();
    expect(await queuedPayloads()).toEqual([]);
    expect(await transcriptOf(done.recordingId)).toMatchObject({ status: 'done' });
    expect(await audioLinesOf(done.recordingId)).toHaveLength(1);
    expect(await transcriptOf(redo.recordingId)).toMatchObject({
      status: 'done',
      methodVersion: 0,
    });

    // オンに戻すと、起こし直す録画から積む
    await writeSetting(world.db, 'transcripts.enabled', true);
    await enqueueTranscribes(deps());
    expect((await transcriptOf(redo.recordingId))?.status).toBe('queued');
  });

  it('ジャンルを外すと、待ちの取り下げと、行・音声の行の削除（字幕の行は残す）。オフでも消す', async () => {
    const drama = await addConverted([DRAMA]);
    const news = await addConverted([NEWS]);
    for (const r of [drama, news]) {
      await world.db.insert(recordingTranscripts).values({
        recordingId: r.recordingId,
        status: 'done',
        methodVersion: TRANSCRIPT_METHOD_VERSION,
        lineCount: 1,
      });
      await world.db.insert(captionLines).values([
        { recordingId: r.recordingId, source: 'audio', startMs: 0, text: '音声' },
        { recordingId: r.recordingId, source: 'caption', startMs: 0, text: '字幕' },
      ]);
    }
    await writeSetting(world.db, 'transcripts.genres', [3]);
    await writeSetting(world.db, 'transcripts.enabled', false);
    expect(await sweepTranscribes(deps())).toBe(1);
    expect(await transcriptOf(news.recordingId)).toBeUndefined();
    expect(await audioLinesOf(news.recordingId)).toEqual([]);
    expect(await captionLinesOf(news.recordingId)).toHaveLength(1);
    expect(await audioLinesOf(drama.recordingId)).toHaveLength(1);
  });
});

describe('管理コマンド', () => {
  it('status：設定、encoder、待ちの数、状態ごとの数、途中の進みを出す。set：設定を書いて合図を出す', async () => {
    const r = await addConverted();
    await enqueueTranscribes(deps());
    await registerTranscriptProgress(deps(), {
      kind: 'transcript-progress',
      recordingId: r.recordingId,
      attempt: 0,
      progressMs: 295_000,
    });
    const out: string[] = [];
    await transcriptsStatus({ db: world.db, print: (l) => out.push(l), redis: world.redis });
    const text = out.join('\n');
    expect(text).toContain('文字起こし：オン');
    expect(text).toContain('enc：ready device=cuda');
    expect(text).toContain('待っている録画：1');
    expect(text).toContain('待ち 1、済み 0、音声なし 0、失敗 0');
    expect(text).toContain(`途中：録画${r.recordingId}`);

    let signalled = 0;
    await transcriptsSet(
      {
        db: world.db,
        print: () => undefined,
        signalReconcile: () => {
          signalled += 1;
          return Promise.resolve();
        },
      },
      { enabled: false, genres: [15, 3, 99] },
    );
    expect(signalled).toBe(1);
    expect(await readTranscriptSettings(world.db)).toEqual({ enabled: false, genres: [3, 15] });
  });
});
