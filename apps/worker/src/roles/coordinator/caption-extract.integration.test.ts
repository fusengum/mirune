import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
  captionLines,
  ensureReservationRecording,
  ensureTimeshiftRecording,
  programMedia,
  programs,
  recordingCaptions,
  recordingTelops,
  recordingTranscripts,
  recordings,
  writeSetting,
} from '@mirune/shared/db';
import { CAPTION_METHOD_VERSION, CAPTION_QUEUE_LIMIT } from '@mirune/shared/domain';
import { type RegistryPayload, captionExtractPayloadSchema, jobIds } from '@mirune/shared/queue';
import { type World, startWorld } from '../../testing/world';
import {
  enqueueCaptionExtracts,
  registerCaptions,
  sweepCaptionExtracts,
  sweepUnplayableCaptions,
  syncCaptionExtracts,
} from './caption-extract';

/*
 * 字幕の取り出しの投入・登録・片づけ（coordinator）の結合テスト：本物のPostgres・Redis。encoderは動かさず、
 * caption-extractキューに積まれたペイロードと、recording_captions・caption_linesの移り変わりを見る
 * （docs/design/caption-search.md §2.2、§2.6、§3、§8）。
 */

let world: World;
const NOW = new Date('2026-11-10T12:00:00+09:00');
const MIN = 60_000;
const NEWS = { lv1: 0x0, lv2: 0x0 };
const DRAMA = { lv1: 0x3, lv2: 0x0 };

beforeAll(async () => {
  world = await startWorld();
}, 120_000);

afterAll(async () => {
  await world.stop();
});

beforeEach(async () => {
  await world.reset();
});

const deps = () => world.deps({ now: () => NOW });
let sequence = 0;

/** 変換済み（ready）を1本作る。放送は新しい順に並べやすいよう、作った順に古くなる */
async function addConverted(
  options: { genres?: { lv1: number; lv2: number }[]; probe?: unknown } = {},
) {
  sequence += 1;
  const fixture = await world.addConverted({
    recordedFrom: new Date(NOW.getTime() - (10 + sequence) * 60 * MIN),
  });
  await world.db
    .update(programs)
    .set({ genres: options.genres ?? [DRAMA] })
    .where(eq(programs.id, fixture.programId));
  if (options.probe !== undefined) {
    await world.db
      .update(programMedia)
      .set({ probe: options.probe })
      .where(eq(programMedia.id, fixture.mediaId));
  }
  const [media] = await world.db
    .select({ recordingId: programMedia.recordingId })
    .from(programMedia)
    .where(eq(programMedia.id, fixture.mediaId));
  return { ...fixture, recordingId: media?.recordingId ?? 0 };
}

/** 予約で録ったDR（recorded）か、「残す」でコピーしたDR（copied）を1本作る */
async function addDr(
  status: 'recorded' | 'copied' | 'available',
  genres: { lv1: number; lv2: number }[] = [DRAMA],
) {
  sequence += 1;
  const recordedFrom = new Date(NOW.getTime() - (10 + sequence) * 60 * MIN);
  const recordedTo = new Date(recordedFrom.getTime() + 30 * MIN);
  const programId = 327380104070000 + sequence;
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
      durationMs: 30 * MIN,
      name: `DR${sequence}`,
      genres,
    });
  const recordingId =
    status === 'recorded'
      ? await ensureReservationRecording(world.db, {
          programId,
          reservationId: 7000 + sequence,
          recordedFrom,
        })
      : await ensureTimeshiftRecording(world.db, {
          programId,
          recorder: 'ch_3273801040',
          recordId: 1_791_000_000 + sequence,
          recordedFrom,
        });
  const [media] = await world.db
    .insert(programMedia)
    .values({
      programId,
      recordingId,
      kind: 'broadcast',
      status,
      storageId: status === 'available' ? null : world.archiveId,
      path: status === 'available' ? null : `${world.storageDir}/dr-${sequence}.ts`,
      sizeBytes: 1_000_000,
      recordedFrom,
      recordedTo,
      estimatedOverwriteAt: status === 'available' ? new Date(NOW.getTime() + 600 * MIN) : null,
    })
    .returning({ id: programMedia.id });
  return { programId, recordingId, mediaId: media?.id ?? 0 };
}

const queuedPayloads = async () =>
  (await world.queues.captionExtract.getJobs(['waiting', 'prioritized', 'delayed'])).map((job) =>
    captionExtractPayloadSchema.parse(job.data),
  );

const captionOf = async (recordingId: number) =>
  (
    await world.db
      .select()
      .from(recordingCaptions)
      .where(eq(recordingCaptions.recordingId, recordingId))
  )[0];

const linesOf = (recordingId: number) =>
  world.db
    .select({ startMs: captionLines.startMs, text: captionLines.text })
    .from(captionLines)
    .where(and(eq(captionLines.recordingId, recordingId), eq(captionLines.source, 'caption')))
    .orderBy(captionLines.startMs);

/** 音声の行（source = 'audio'）。coordinatorの登録を通さず、試験が直接入れる */
const addAudioLines = (recordingId: number) =>
  world.db.insert(captionLines).values([
    { recordingId, source: 'audio', startMs: 500, text: '音声から' },
    { recordingId, source: 'audio', startMs: 1500, text: '音声から2' },
  ]);
const audioLinesOf = (recordingId: number) =>
  world.db
    .select({ text: captionLines.text })
    .from(captionLines)
    .where(and(eq(captionLines.recordingId, recordingId), eq(captionLines.source, 'audio')));
const addTranscript = (recordingId: number) =>
  world.db
    .insert(recordingTranscripts)
    .values({ recordingId, status: 'done', methodVersion: 1, lineCount: 2 });

/** テロップの行（source = 'telop'）と状態。テロップの登録を通さず、試験が直接入れる（docs/design/transcript-search.md §8.5） */
const addTelop = async (recordingId: number) => {
  await world.db
    .insert(captionLines)
    .values({ recordingId, source: 'telop', startMs: 3000, text: 'テロップ' });
  await world.db
    .insert(recordingTelops)
    .values({ recordingId, status: 'done', methodVersion: 1, lineCount: 1 });
};
const telopLinesOf = (recordingId: number) =>
  world.db
    .select({ text: captionLines.text })
    .from(captionLines)
    .where(and(eq(captionLines.recordingId, recordingId), eq(captionLines.source, 'telop')));

type RegisterPayload = Extract<RegistryPayload, { kind: 'register-captions' }>;
const registerPayload = (over: Partial<RegisterPayload> & Pick<RegisterPayload, 'recordingId'>) =>
  ({
    kind: 'register-captions',
    attempt: 0,
    mediaId: 1,
    outcome: 'done',
    originPts: 900_000,
    lines: [],
    metrics: {},
    ...over,
  }) satisfies RegisterPayload;

describe('積む条件', () => {
  it('変換済み（ready）と、ファイルで残るDR（予約で録った、残してコピーした）を積む。リングのみのDRは積まない', async () => {
    const converted = await addConverted();
    const reserved = await addDr('recorded');
    const copied = await addDr('copied');
    const ringOnly = await addDr('available');

    expect(await enqueueCaptionExtracts(deps())).toBe(3);
    const payloads = await queuedPayloads();
    expect(payloads.map((p) => p.recordingId).sort()).toEqual(
      [converted.recordingId, reserved.recordingId, copied.recordingId].sort(),
    );
    const job = payloads.find((p) => p.recordingId === converted.recordingId);
    expect(job).toMatchObject({
      attempt: 0,
      mediaId: converted.mediaId,
      file: { storageId: world.archiveId, path: converted.path },
    });
    expect(await captionOf(ringOnly.recordingId)).toBeUndefined();
    expect((await captionOf(converted.recordingId))?.status).toBe('queued');
    expect((await captionOf(converted.recordingId))?.methodVersion).toBe(CAPTION_METHOD_VERSION);
  });

  it('同じ録画に変換済みとDRがあれば、変換済みを読む', async () => {
    const converted = await addConverted();
    // 同じ録画にファイルで残るDRも付ける
    await world.db.insert(programMedia).values({
      programId: converted.programId,
      recordingId: converted.recordingId,
      kind: 'broadcast',
      status: 'copied',
      storageId: world.archiveId,
      path: `${world.storageDir}/copy.ts`,
      sizeBytes: 1_000,
    });
    expect(await enqueueCaptionExtracts(deps())).toBe(1);
    expect((await queuedPayloads())[0]?.mediaId).toBe(converted.mediaId);
  });

  it('変換済みのprobeに字幕のESがないと分かっている録画は、積まずにnoneの行だけを作る。字幕の有無が分からなければ積む', async () => {
    const none = await addConverted({ probe: { hasCaption: false } });
    const unknown = await addConverted({ probe: { durationSec: 10 } });
    const has = await addConverted({ probe: { hasCaption: true } });
    expect(await enqueueCaptionExtracts(deps())).toBe(2);
    expect((await captionOf(none.recordingId))?.status).toBe('none');
    expect((await captionOf(unknown.recordingId))?.status).toBe('queued');
    expect((await captionOf(has.recordingId))?.status).toBe('queued');
    expect((await queuedPayloads()).map((p) => p.recordingId)).not.toContain(none.recordingId);
    // 2回目は何も積まない（行がある）
    expect(await enqueueCaptionExtracts(deps())).toBe(0);
  });

  it('選んだジャンルの番組のみ積む。何も選んでいなければ積まない。既定はすべて', async () => {
    const drama = await addConverted({ genres: [DRAMA] });
    const news = await addConverted({ genres: [NEWS] });
    const none = await addConverted({ genres: [] });
    await writeSetting(world.db, 'captions.genres', [3]);
    expect(await enqueueCaptionExtracts(deps())).toBe(1);
    expect((await queuedPayloads()).map((p) => p.recordingId)).toEqual([drama.recordingId]);
    expect(await captionOf(news.recordingId)).toBeUndefined();

    await writeSetting(world.db, 'captions.genres', []);
    expect(await enqueueCaptionExtracts(deps())).toBe(0);

    // ジャンルのない番組は「その他」（0xF）
    await writeSetting(world.db, 'captions.genres', [15]);
    expect(await enqueueCaptionExtracts(deps())).toBe(1);
    expect((await captionOf(none.recordingId))?.status).toBe('queued');

    // 既定（行がない）はすべて
    await world.db.execute(sql`delete from settings where key = 'captions.genres'`);
    expect(await enqueueCaptionExtracts(deps())).toBe(1);
    expect((await captionOf(news.recordingId))?.status).toBe('queued');
  });

  it('待ちはCAPTION_QUEUE_LIMITまで。新しい放送から積み、待ちが減れば続きを積む', async () => {
    const made: number[] = [];
    for (let i = 0; i < CAPTION_QUEUE_LIMIT + 3; i += 1) {
      made.push((await addConverted()).recordingId);
    }
    expect(await enqueueCaptionExtracts(deps())).toBe(CAPTION_QUEUE_LIMIT);
    // 作った順に古くなるので、先に作った（新しい）ものから積まれる
    const queued = new Set((await queuedPayloads()).map((p) => p.recordingId));
    for (const recordingId of made.slice(0, CAPTION_QUEUE_LIMIT)) {
      expect(queued.has(recordingId)).toBe(true);
    }
    expect(await enqueueCaptionExtracts(deps())).toBe(0);
    // 2本が登録されれば、2本ぶん続きを積む
    for (const recordingId of made.slice(0, 2)) {
      await registerCaptions(deps(), registerPayload({ recordingId, outcome: 'none' }));
    }
    expect(await enqueueCaptionExtracts(deps())).toBe(2);
  }, 60_000);

  it('前の手順（method_version）で取り出した録画と、別の実体が使えるようになった失敗の録画は、attemptを進めて積み直す', async () => {
    const old = await addConverted();
    const failedSame = await addConverted();
    const failedOther = await addConverted();
    await world.db.insert(recordingCaptions).values([
      {
        recordingId: old.recordingId,
        status: 'done',
        methodVersion: CAPTION_METHOD_VERSION - 1,
        attempt: 2,
        sourceMediaId: old.mediaId,
      },
      {
        recordingId: failedSame.recordingId,
        status: 'failed',
        methodVersion: CAPTION_METHOD_VERSION,
        sourceMediaId: failedSame.mediaId,
      },
      {
        recordingId: failedOther.recordingId,
        status: 'failed',
        methodVersion: CAPTION_METHOD_VERSION,
        sourceMediaId: null,
      },
    ]);
    expect(await enqueueCaptionExtracts(deps())).toBe(2);
    expect(await captionOf(old.recordingId)).toMatchObject({
      status: 'queued',
      attempt: 3,
      methodVersion: CAPTION_METHOD_VERSION,
    });
    expect(await captionOf(failedOther.recordingId)).toMatchObject({
      status: 'queued',
      attempt: 1,
      sourceMediaId: failedOther.mediaId,
    });
    expect((await captionOf(failedSame.recordingId))?.status).toBe('failed');
    const attempts = Object.fromEntries(
      (await queuedPayloads()).map((p) => [p.recordingId, p.attempt]),
    );
    expect(attempts).toEqual({ [old.recordingId]: 3, [failedOther.recordingId]: 1 });
  });

  it('ジョブがキューから消えた待ちの行は積み直す。積んだばかりの行は積み直さない', async () => {
    const lost = await addConverted();
    await world.db.insert(recordingCaptions).values({
      recordingId: lost.recordingId,
      status: 'queued',
      methodVersion: CAPTION_METHOD_VERSION,
      sourceMediaId: lost.mediaId,
      updatedAt: new Date(NOW.getTime() - 30 * MIN),
    });
    expect(await enqueueCaptionExtracts(deps())).toBe(1);
    expect(
      await world.queues.captionExtract.getJob(jobIds.captionExtract(lost.recordingId, 0)),
    ).toBeDefined();

    const fresh = await addConverted();
    await world.db.insert(recordingCaptions).values({
      recordingId: fresh.recordingId,
      status: 'queued',
      methodVersion: CAPTION_METHOD_VERSION,
      sourceMediaId: fresh.mediaId,
      updatedAt: new Date(NOW.getTime() - MIN),
    });
    expect(await enqueueCaptionExtracts(deps())).toBe(0);
  });
});

describe('登録', () => {
  it('その録画の行を入れ直す。NULと空の文は入れず、500文字で切る', async () => {
    const { recordingId, mediaId } = await addConverted();
    await enqueueCaptionExtracts(deps());
    const outcome = await registerCaptions(
      deps(),
      registerPayload({
        recordingId,
        mediaId,
        lines: [
          [1000, 'こんにちは'],
          [2000, '  '],
          [3000, `ま\0ち${'あ'.repeat(600)}`],
        ],
      }),
    );
    expect(outcome).toBe('registered');
    expect(await captionOf(recordingId)).toMatchObject({
      status: 'done',
      lineCount: 2,
      originPts: 900_000,
      sourceMediaId: mediaId,
      error: null,
    });
    const lines = await linesOf(recordingId);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ startMs: 1000, text: 'こんにちは' });
    expect(lines[1]?.text.startsWith('まち')).toBe(true);
    expect(lines[1]?.text).toHaveLength(500);
    expect(lines.some((line) => line.text.includes('\0'))).toBe(false);
  });

  it('積み直したあとの結果は、古い行を消して入れ直す。古いattemptの結果と、登録済みの再送は捨てる', async () => {
    const { recordingId, mediaId } = await addConverted();
    await enqueueCaptionExtracts(deps());
    await registerCaptions(deps(), registerPayload({ recordingId, mediaId, lines: [[0, '古い']] }));
    // 登録済みの再送（待ちでない）
    expect(
      await registerCaptions(
        deps(),
        registerPayload({ recordingId, mediaId, lines: [[0, '再送']] }),
      ),
    ).toBe('stale');
    expect(await linesOf(recordingId)).toEqual([{ startMs: 0, text: '古い' }]);

    // 手順のバージョンが上がって積み直された
    await world.db
      .update(recordingCaptions)
      .set({ methodVersion: CAPTION_METHOD_VERSION - 1 })
      .where(eq(recordingCaptions.recordingId, recordingId));
    expect(await enqueueCaptionExtracts(deps())).toBe(1);
    expect((await captionOf(recordingId))?.attempt).toBe(1);
    // 古いattemptの結果は捨てる
    expect(
      await registerCaptions(
        deps(),
        registerPayload({ recordingId, mediaId, attempt: 0, lines: [[0, '遅れて届いた']] }),
      ),
    ).toBe('stale');
    expect(await linesOf(recordingId)).toEqual([{ startMs: 0, text: '古い' }]);
    expect(
      await registerCaptions(
        deps(),
        registerPayload({
          recordingId,
          mediaId,
          attempt: 1,
          lines: [
            [0, '新しい'],
            [500, '続き'],
          ],
        }),
      ),
    ).toBe('registered');
    expect(await linesOf(recordingId)).toEqual([
      { startMs: 0, text: '新しい' },
      { startMs: 500, text: '続き' },
    ]);
    expect((await captionOf(recordingId))?.lineCount).toBe(2);
  });

  it('行が0の録画は、doneのまま（失敗でもnoneでもない）。noneは行を空にする。failedは前の字幕を残す', async () => {
    const empty = await addConverted();
    const none = await addConverted();
    const failed = await addConverted();
    await enqueueCaptionExtracts(deps());
    await registerCaptions(deps(), registerPayload({ recordingId: empty.recordingId, lines: [] }));
    expect(await captionOf(empty.recordingId)).toMatchObject({ status: 'done', lineCount: 0 });
    await registerCaptions(
      deps(),
      registerPayload({ recordingId: none.recordingId, outcome: 'none', lines: [] }),
    );
    expect((await captionOf(none.recordingId))?.status).toBe('none');

    await registerCaptions(
      deps(),
      registerPayload({ recordingId: failed.recordingId, lines: [[0, '前の字幕']] }),
    );
    await world.db
      .update(recordingCaptions)
      .set({ methodVersion: 0 })
      .where(eq(recordingCaptions.recordingId, failed.recordingId));
    await enqueueCaptionExtracts(deps());
    await registerCaptions(
      deps(),
      registerPayload({
        recordingId: failed.recordingId,
        attempt: 1,
        outcome: 'failed',
        originPts: null,
        error: 'ファイルがない',
      }),
    );
    expect(await captionOf(failed.recordingId)).toMatchObject({
      status: 'failed',
      error: 'ファイルがない',
      lineCount: 1,
    });
    expect(await linesOf(failed.recordingId)).toEqual([{ startMs: 0, text: '前の字幕' }]);
  });

  it('番組の字幕ありは、取り出した行の数で決める（字幕の流れだけあって中身が空の局がある）', async () => {
    const hasCaptionOf = async (programId: number) =>
      (
        await world.db
          .select({ hasCaption: programs.hasCaption })
          .from(programs)
          .where(eq(programs.id, programId))
      )[0]?.hasCaption;
    const withLines = await addConverted();
    const empty = await addConverted();
    const none = await addConverted();
    await world.db
      .update(programs)
      .set({ hasCaption: true })
      .where(eq(programs.id, empty.programId));
    await enqueueCaptionExtracts(deps());

    await registerCaptions(
      deps(),
      registerPayload({ recordingId: withLines.recordingId, lines: [[0, '字幕']] }),
    );
    await registerCaptions(deps(), registerPayload({ recordingId: empty.recordingId, lines: [] }));
    await registerCaptions(
      deps(),
      registerPayload({ recordingId: none.recordingId, outcome: 'none', lines: [] }),
    );
    expect(await hasCaptionOf(withLines.programId)).toBe(true);
    expect(await hasCaptionOf(empty.programId)).toBe(false);
    expect(await hasCaptionOf(none.programId)).toBe(false);
  });

  it('行がない録画（ジャンルから外した、消えた）の結果は捨てる', async () => {
    const { recordingId } = await addConverted();
    expect(
      await registerCaptions(deps(), registerPayload({ recordingId, lines: [[0, 'x']] })),
    ).toBe('stale');
    expect(await linesOf(recordingId)).toEqual([]);
  });

  it('字幕の入れ直しは、テロップの行を消さない（noneも）', async () => {
    const { recordingId, mediaId } = await addConverted();
    await enqueueCaptionExtracts(deps());
    await addTelop(recordingId);
    await registerCaptions(deps(), registerPayload({ recordingId, mediaId, lines: [[0, '字幕']] }));
    await world.db
      .update(recordingCaptions)
      .set({ methodVersion: 0 })
      .where(eq(recordingCaptions.recordingId, recordingId));
    await enqueueCaptionExtracts(deps());
    await registerCaptions(
      deps(),
      registerPayload({ recordingId, mediaId, attempt: 1, outcome: 'none' }),
    );
    expect(await linesOf(recordingId)).toEqual([]);
    expect(await telopLinesOf(recordingId)).toEqual([{ text: 'テロップ' }]);
  });

  it('字幕の入れ直しは、音声の行を消さない', async () => {
    const { recordingId, mediaId } = await addConverted();
    await enqueueCaptionExtracts(deps());
    await addAudioLines(recordingId);
    await registerCaptions(deps(), registerPayload({ recordingId, mediaId, lines: [[0, '古い']] }));
    await world.db
      .update(recordingCaptions)
      .set({ methodVersion: CAPTION_METHOD_VERSION - 1 })
      .where(eq(recordingCaptions.recordingId, recordingId));
    await enqueueCaptionExtracts(deps());
    await registerCaptions(
      deps(),
      registerPayload({ recordingId, mediaId, attempt: 1, lines: [[0, '新しい']] }),
    );
    expect(await linesOf(recordingId)).toEqual([{ startMs: 0, text: '新しい' }]);
    expect(await audioLinesOf(recordingId)).toHaveLength(2);
    // noneも字幕の行のみ空にする
    await world.db
      .update(recordingCaptions)
      .set({ methodVersion: 0 })
      .where(eq(recordingCaptions.recordingId, recordingId));
    await enqueueCaptionExtracts(deps());
    await registerCaptions(
      deps(),
      registerPayload({ recordingId, mediaId, attempt: 2, outcome: 'none' }),
    );
    expect(await linesOf(recordingId)).toEqual([]);
    expect(await audioLinesOf(recordingId)).toHaveLength(2);
  });

  it('録画の行は、字幕の行（recording_captions）がなくても持てる。録画を消すと、字幕と音声の行が一緒に消える（cascade）', async () => {
    const { recordingId } = await addConverted();
    await addAudioLines(recordingId);
    // 字幕の行がなくても、音声の行を入れられた
    expect(await audioLinesOf(recordingId)).toHaveLength(2);
    await world.db.insert(captionLines).values({ recordingId, startMs: 0, text: '字幕' });
    await world.db.delete(programMedia).where(eq(programMedia.recordingId, recordingId));
    await world.db.delete(recordings).where(eq(recordings.id, recordingId));
    const rest = await world.db
      .select({ id: captionLines.id })
      .from(captionLines)
      .where(eq(captionLines.recordingId, recordingId));
    expect(rest).toEqual([]);
  });
});

describe('ジャンルの選択を変えたとき（§2.6）', () => {
  it('外したジャンルは、待ちのジョブを取り下げ、取り出し済みの字幕も消す。戻すと、取り出し直す', async () => {
    const drama = await addConverted({ genres: [DRAMA] });
    const news = await addConverted({ genres: [NEWS] });
    await enqueueCaptionExtracts(deps());
    // ドラマは取り出し済み、ニュースは待ち
    await registerCaptions(
      deps(),
      registerPayload({ recordingId: drama.recordingId, lines: [[0, 'ドラマの字幕']] }),
    );
    expect(
      await world.queues.captionExtract.getJobs(['waiting', 'prioritized', 'delayed']),
    ).toHaveLength(2);

    await writeSetting(world.db, 'captions.genres', [0]);
    expect(await sweepCaptionExtracts(deps())).toBe(1);
    expect(await captionOf(drama.recordingId)).toBeUndefined();
    expect(await linesOf(drama.recordingId)).toEqual([]);
    expect((await captionOf(news.recordingId))?.status).toBe('queued');

    // ニュースを外す：待ちのジョブも取り下げる
    await writeSetting(world.db, 'captions.genres', [3]);
    await syncCaptionExtracts(deps());
    expect(await captionOf(news.recordingId)).toBeUndefined();
    expect((await queuedPayloads()).map((p) => p.recordingId)).not.toContain(news.recordingId);
    // 音声の行は、字幕のジャンルを外しても消さない（別の設定）
    // ドラマを戻したので、取り出し直す（前に積んだ同じIDのジョブは、完了せずにまだキューにあるので、積み直しは弾かれる）
    expect((await captionOf(drama.recordingId))?.status).toBe('queued');
    expect((await captionOf(drama.recordingId))?.attempt).toBe(0);
  });

  it('外したジャンルの字幕の行を消しても、音声の行と文字起こしの状態は残る', async () => {
    const drama = await addConverted({ genres: [DRAMA] });
    await enqueueCaptionExtracts(deps());
    await registerCaptions(
      deps(),
      registerPayload({ recordingId: drama.recordingId, lines: [[0, 'ドラマの字幕']] }),
    );
    await addAudioLines(drama.recordingId);
    await addTranscript(drama.recordingId);
    await addTelop(drama.recordingId);

    await writeSetting(world.db, 'captions.genres', [0]);
    expect(await sweepCaptionExtracts(deps())).toBe(1);
    expect(await captionOf(drama.recordingId)).toBeUndefined();
    expect(await linesOf(drama.recordingId)).toEqual([]);
    expect(await audioLinesOf(drama.recordingId)).toHaveLength(2);
    expect(await telopLinesOf(drama.recordingId)).toHaveLength(1);
    const transcripts = await world.db
      .select()
      .from(recordingTranscripts)
      .where(eq(recordingTranscripts.recordingId, drama.recordingId));
    expect(transcripts).toHaveLength(1);
  });

  it('すべてのジャンルを選んでいれば、何も消さない', async () => {
    const { recordingId } = await addConverted({ genres: [NEWS] });
    await enqueueCaptionExtracts(deps());
    expect(await sweepCaptionExtracts(deps())).toBe(0);
    expect((await captionOf(recordingId))?.status).toBe('queued');
  });
});

describe('再生できる実体がなくなった録画の字幕（§8）', () => {
  it('変換済みもDRもなくなった録画の字幕を消す。どちらかが残っていれば残す', async () => {
    const gone = await addConverted();
    const kept = await addConverted();
    await enqueueCaptionExtracts(deps());
    for (const recordingId of [gone.recordingId, kept.recordingId]) {
      await registerCaptions(deps(), registerPayload({ recordingId, lines: [[0, 'あ']] }));
    }
    // 残る録画にDRも付けて、変換済みを消す
    await world.db.insert(programMedia).values({
      programId: kept.programId,
      recordingId: kept.recordingId,
      kind: 'broadcast',
      status: 'copied',
      storageId: world.archiveId,
      path: `${world.storageDir}/copy.ts`,
    });
    await world.db
      .update(programMedia)
      .set({ deletedAt: NOW, status: 'deleted' })
      .where(eq(programMedia.recordingId, gone.recordingId));
    await world.db
      .update(programMedia)
      .set({ deletedAt: NOW, status: 'deleted' })
      .where(eq(programMedia.id, kept.mediaId));

    expect(await sweepUnplayableCaptions(deps())).toBe(1);
    expect(await captionOf(gone.recordingId)).toBeUndefined();
    expect(await linesOf(gone.recordingId)).toEqual([]);
    expect((await captionOf(kept.recordingId))?.status).toBe('done');
  });
  it('文字起こしの状態と音声の行だけがある録画（字幕の行がない）も、再生できなければ、状態・行をすべて消す', async () => {
    const gone = await addConverted();
    const kept = await addConverted();
    for (const { recordingId } of [gone, kept]) {
      await addAudioLines(recordingId);
      await addTranscript(recordingId);
    }
    await world.db
      .update(programMedia)
      .set({ deletedAt: NOW, status: 'deleted' })
      .where(eq(programMedia.recordingId, gone.recordingId));

    expect(await sweepUnplayableCaptions(deps())).toBe(1);
    expect(await audioLinesOf(gone.recordingId)).toEqual([]);
    expect(
      await world.db
        .select()
        .from(recordingTranscripts)
        .where(eq(recordingTranscripts.recordingId, gone.recordingId)),
    ).toEqual([]);
    expect(await audioLinesOf(kept.recordingId)).toHaveLength(2);
  });

  it('テロップの状態と行だけがある録画も、再生できなければ消す。再生できる録画のものは残す', async () => {
    const gone = await addConverted();
    const kept = await addConverted();
    for (const { recordingId } of [gone, kept]) await addTelop(recordingId);
    await world.db
      .update(programMedia)
      .set({ deletedAt: NOW, status: 'deleted' })
      .where(eq(programMedia.recordingId, gone.recordingId));

    expect(await sweepUnplayableCaptions(deps())).toBe(1);
    expect(await telopLinesOf(gone.recordingId)).toEqual([]);
    expect(
      await world.db
        .select()
        .from(recordingTelops)
        .where(eq(recordingTelops.recordingId, gone.recordingId)),
    ).toEqual([]);
    expect(await telopLinesOf(kept.recordingId)).toHaveLength(1);
  });

  it('字幕も音声も持つ録画は、字幕の行と音声の行をどちらも消す', async () => {
    const gone = await addConverted();
    await enqueueCaptionExtracts(deps());
    await registerCaptions(
      deps(),
      registerPayload({ recordingId: gone.recordingId, lines: [[0, '字幕']] }),
    );
    await addAudioLines(gone.recordingId);
    await addTranscript(gone.recordingId);
    await world.db
      .update(programMedia)
      .set({ deletedAt: NOW, status: 'deleted' })
      .where(eq(programMedia.recordingId, gone.recordingId));
    expect(await sweepUnplayableCaptions(deps())).toBe(1);
    const left = await world.db
      .select({ id: captionLines.id })
      .from(captionLines)
      .where(eq(captionLines.recordingId, gone.recordingId));
    expect(left).toEqual([]);
  });
});
