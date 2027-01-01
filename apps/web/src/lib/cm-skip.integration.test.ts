import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  cmLogos,
  createDb,
  ensureTimeshiftRecording,
  programMedia,
  programs,
  recordings,
  runMigrations,
  seed,
  storages,
} from '@mirune/shared/db';
import { readLgd, writeLgd } from '@mirune/shared/domain';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';
import {
  activateLogo,
  cancelLogo,
  canRequestFrames,
  createLogo,
  deleteLogo,
  getLogo,
  importLogo,
  listCmSkipChannels,
  listLogoRecordings,
  setChannelCmDetection,
  logoFilePath,
  startImportCheck,
  startRecheck,
  startScan,
  stopChannel,
} from './cm-skip';

/* CMスキップのロゴ作りのAPIの中身：状態の移り変わり、録画の選び方、画像のパス（本物のPostgres） */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId: number;
let storageId: number;
const NOW = new Date('2026-11-09T12:00:00+09:00');
const MIN = 60_000;
const RECORDER = 'ch_3273801040';
let sequence = 0;

async function addRecording(
  name: string,
  endedMinutesAgo: number,
  minutes = 30,
  genres: { lv1: number; lv2?: number }[] = [],
) {
  sequence += 1;
  const recordedTo = new Date(NOW.getTime() - endedMinutesAgo * MIN);
  const recordedFrom = new Date(recordedTo.getTime() - minutes * MIN);
  const programId = 327380104080000 + sequence;
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId,
      eventId: sequence,
      startAt: recordedFrom,
      endAt: recordedTo,
      durationMs: minutes * MIN,
      name,
      genres,
    });
  const recordId = 1_790_000_000 + sequence;
  const recordingId = await ensureTimeshiftRecording(db, {
    programId,
    recorder: RECORDER,
    recordId,
    recordedFrom,
  });
  await db.insert(programMedia).values({
    programId,
    recordingId,
    kind: 'broadcast',
    status: 'available',
    recordedFrom,
    recordedTo,
    durationMs: minutes * MIN,
  });
  return { programId, recordId, recordingId };
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  const [storage] = await db
    .insert(storages)
    .values({ name: 'archive', kind: 'archive', path: '/srv/mirune/archive/main' })
    .returning();
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32738,
      serviceId: 1040,
      mirakcServiceId: 32738 * 100000 + 1040,
      name: '日テレ１',
      type: 'GR',
      channel: '25',
      transportGroup: 'GR25',
      timeshiftEnabled: true,
    })
    .returning();
  if (storage === undefined || channel === undefined) throw new Error('準備に失敗した');
  storageId = storage.id;
  channelId = channel.id;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

beforeEach(async () => {
  await db.delete(cmLogos);
  await db.delete(programMedia);
  await db.delete(recordings);
  await db.delete(programs);
  sequence = 0;
});

describe('ロゴ作りのAPI', () => {
  it('使える録画は20分以上の終わった録画で、30分以上を先に、新しい順', async () => {
    const older = await addRecording('アニメ', 120);
    const short = await addRecording('ミニ番組', 10, 25);
    await addRecording('ニュース', 5, 10);
    const newer = await addRecording('ドラマ', 30);
    const list = await listLogoRecordings(db, channelId, NOW);
    expect(list.map((r) => r.recordingId)).toEqual([
      newer.recordingId,
      older.recordingId,
      short.recordingId,
    ]);
    expect(list[0]).toMatchObject({ name: 'ドラマ', durationMs: 30 * MIN });
  });

  it('下書きを作る。作業中のロゴが局にあれば作らず、使えない録画は断る', async () => {
    const rec = await addRecording('アニメ', 60);
    const first = await createLogo(db, { channelId, recordingId: rec.recordingId }, null, NOW);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(await getLogo(db, first.id)).toMatchObject({ version: 1, status: 'draft', attempt: 0 });
    expect(await createLogo(db, { channelId, recordingId: rec.recordingId }, null, NOW)).toEqual({
      ok: false,
      error: 'working_exists',
    });
    await db.update(cmLogos).set({ status: 'failed' }).where(eq(cmLogos.id, first.id));
    expect(await createLogo(db, { channelId, recordingId: 999_999 }, null, NOW)).toEqual({
      ok: false,
      error: 'no_recording',
    });
    const second = await createLogo(db, { channelId, recordingId: rec.recordingId }, null, NOW);
    expect(second.ok && (await getLogo(db, second.id))?.version).toBe(2);
    expect(await createLogo(db, { channelId: 9999, recordingId: 1 }, null, NOW)).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('解析は候補の場面が出てから、決まりに合う矩形で始める。中止で下書きに戻る', async () => {
    const rec = await addRecording('アニメ', 60);
    const created = await createLogo(db, { channelId, recordingId: rec.recordingId }, null, NOW);
    if (!created.ok) throw new Error('作れなかった');
    const { id } = created;
    const rect = { x: 1310, y: 70, w: 110, h: 46 };
    // 場面がまだない
    expect(await startScan(db, id, { frameIndex: 0, rect })).toEqual({
      ok: false,
      error: 'conflict',
    });
    await db
      .update(cmLogos)
      .set({
        frameWidth: 1440,
        frameHeight: 1080,
        frames: {
          round: 0,
          items: [{ index: 3, sec: 500, file: 'frame-r0-03.jpg' }],
          selected: null,
        },
      })
      .where(eq(cmLogos.id, id));
    expect(await canRequestFrames(db, id)).toEqual({ ok: true });
    expect(await startScan(db, id, { frameIndex: 3, rect: { ...rect, x: 1311 } })).toEqual({
      ok: false,
      error: 'bad_rect',
      problem: 'not_even',
    });
    expect(await startScan(db, id, { frameIndex: 3, rect: { ...rect, x: 1340 } })).toMatchObject({
      problem: 'outside',
    });
    expect(await startScan(db, id, { frameIndex: 3, rect })).toEqual({ ok: true });
    expect(await getLogo(db, id)).toMatchObject({
      status: 'scanning',
      rect,
      frames: { selected: 3 },
      display: { width: 1920, height: 1080 },
    });
    expect(await canRequestFrames(db, id)).toEqual({ ok: false, error: 'conflict' });
    expect(await cancelLogo(db, id)).toEqual({ ok: true });
    expect((await getLogo(db, id))?.status).toBe('draft');
    expect(await cancelLogo(db, id)).toEqual({ ok: true });
  });

  it('「合っていません」は使えない。使うと同じ局・同じ大きさの前のロゴは使い終わりになり、戻せる', async () => {
    const rec = await addRecording('アニメ', 60);
    const base = {
      channelId,
      sourceRecordingId: rec.recordingId,
      frameWidth: 1440,
      frameHeight: 1080,
      lgd: Buffer.from('lgd'),
      storageId,
    };
    const [old, poor, good] = await db
      .insert(cmLogos)
      .values([
        { ...base, version: 1, status: 'active' as const, verdict: 'good' as const },
        { ...base, version: 2, status: 'failed' as const, verdict: 'poor' as const },
        { ...base, version: 3, status: 'ready' as const, verdict: 'caution' as const },
      ])
      .returning();
    if (old === undefined || poor === undefined || good === undefined) throw new Error('準備');
    await db.update(cmLogos).set({ status: 'ready' }).where(eq(cmLogos.id, poor.id));
    expect(await activateLogo(db, poor.id, NOW)).toEqual({ ok: false, error: 'conflict' });
    expect((await getLogo(db, good.id))?.canActivate).toBe(true);
    expect(await activateLogo(db, good.id, NOW)).toEqual({ ok: true });
    expect((await getLogo(db, old.id))?.status).toBe('retired');
    expect((await getLogo(db, good.id))?.status).toBe('active');
    // 使用中は消せない、前のロゴに戻せる
    expect(await deleteLogo(db, good.id)).toEqual({ ok: false, error: 'conflict' });
    expect(await activateLogo(db, old.id, NOW)).toEqual({ ok: true });
    expect((await getLogo(db, good.id))?.status).toBe('retired');

    const [summary] = await listCmSkipChannels(db);
    expect(summary).toMatchObject({
      channelId,
      active: { id: old.id, version: 1 },
      ready: { id: poor.id, verdict: 'poor' },
      working: null,
    });
    expect(summary?.previous.map((p) => p.id)).toEqual([good.id]);

    // 「CM解析する」は既定でオン。オフにしてもロゴ（active）は消えない
    expect(summary?.detect).toBe(true);
    expect(await setChannelCmDetection(db, channelId, false)).toBe(true);
    expect(await setChannelCmDetection(db, channelId + 999, false)).toBe(false);
    const [off] = await listCmSkipChannels(db);
    expect(off).toMatchObject({ detect: false, active: { id: old.id } });
    await setChannelCmDetection(db, channelId, true);

    expect(await stopChannel(db, channelId, NOW)).toBe(1);
    expect((await listCmSkipChannels(db))[0]?.active).toBeNull();
    expect(await deleteLogo(db, good.id)).toEqual({ ok: true });
  });

  it('ロゴのデータを読み込む：Miruneの形に直して下書きにし、録画に収まれば確かめに進む', async () => {
    const rec = await addRecording('アニメ', 60);
    // 架空のロゴ（中央に四角）の .lgd。ファイルは見本として合成する
    const w = 40;
    const h = 20;
    const pixels = new Int16Array(w * h * 6);
    for (let i = 0; i < w * h; i += 1) {
      const x = i % w;
      const y = Math.floor(i / w);
      if (x > 4 && x < w - 4 && y > 4 && y < h - 4) pixels.set([400, 3800, 400, 0, 400, 0], i * 6);
    }
    const sample = (x: number) =>
      writeLgd({ name: 'SAMPLE', x, y: 60, w, h, fadeIn: 2, fadeOut: 2, start: 0, end: 0, pixels });
    const input = { channelId, recordingId: rec.recordingId, index: 0 };

    expect(
      await importLogo(db, input, { name: 'a.png', bytes: new Uint8Array(64) }, null, NOW),
    ).toEqual({ ok: false, error: 'bad_file', reason: 'not_logo_file' });
    expect(
      await importLogo(
        db,
        { ...input, index: 1 },
        { name: 'a.lgd', bytes: sample(1300) },
        null,
        NOW,
      ),
    ).toEqual({ ok: false, error: 'bad_logo' });

    const created = await importLogo(
      db,
      input,
      { name: 'C:\\logo\\SAMPLE.lgd', bytes: sample(1300) },
      null,
      NOW,
    );
    if (!created.ok) throw new Error('読み込めなかった');
    const { id } = created;
    const logo = await getLogo(db, id);
    expect(logo).toMatchObject({
      status: 'draft',
      rect: { x: 1300, y: 60, w, h },
      imported: { kind: 'lgd', fileName: 'SAMPLE.lgd', name: 'SAMPLE', index: 0, count: 1 },
      scan: null,
    });
    const [row] = await db.select().from(cmLogos).where(eq(cmLogos.id, id));
    const stored = readLgd(new Uint8Array(row?.lgd ?? Buffer.alloc(0)));
    expect(stored).toMatchObject({ name: `mirune-1040-${id}`, x: 1300, fadeIn: 0, fadeOut: 0 });
    expect(Array.from(stored.pixels)).toEqual(Array.from(pixels));
    // 作業中のロゴがあれば読み込まない
    expect(await importLogo(db, input, { name: 'b.lgd', bytes: sample(1300) }, null, NOW)).toEqual({
      ok: false,
      error: 'working_exists',
    });

    // 読み込んだロゴは解析しない。場面が届くまでは確かめられない
    await expect(
      startScan(db, id, { frameIndex: 0, rect: { x: 1300, y: 60, w, h } }),
    ).resolves.toEqual({
      ok: false,
      error: 'conflict',
    });
    expect(await startImportCheck(db, id)).toEqual({ ok: false, error: 'conflict' });
    await db.update(cmLogos).set({ frameWidth: 1440, frameHeight: 1080 }).where(eq(cmLogos.id, id));
    expect(await startImportCheck(db, id)).toEqual({ ok: true });
    expect(await getLogo(db, id)).toMatchObject({ status: 'checking', checks: [] });
    // 確かめ中はやり直せない。失敗のあとはやり直せる
    expect(await startImportCheck(db, id)).toEqual({ ok: false, error: 'conflict' });
    await db.update(cmLogos).set({ status: 'failed' }).where(eq(cmLogos.id, id));
    expect(await startImportCheck(db, id)).toEqual({ ok: true });
  });

  it('読み込んだロゴが局の録画の映像に収まらなければ、確かめに進まない', async () => {
    const rec = await addRecording('アニメ', 60);
    const pixels = new Int16Array(144 * 76 * 6).fill(500);
    const bytes = writeLgd({
      name: 'BS',
      x: 1740,
      y: 14,
      w: 144,
      h: 76,
      fadeIn: 0,
      fadeOut: 0,
      start: 0,
      end: 0,
      pixels,
    });
    const created = await importLogo(
      db,
      { channelId, recordingId: rec.recordingId, index: 0 },
      { name: 'bs.lgd', bytes },
      null,
      NOW,
    );
    if (!created.ok) throw new Error('読み込めなかった');
    await db
      .update(cmLogos)
      .set({ frameWidth: 1440, frameHeight: 1080 })
      .where(eq(cmLogos.id, created.id));
    expect(await startImportCheck(db, created.id)).toEqual({
      ok: false,
      error: 'bad_fit',
      problem: 'outside',
    });
  });

  it('画像のパスは決まった名前だけを、保存先の下に作る', async () => {
    const rec = await addRecording('アニメ', 60);
    const [logo] = await db
      .insert(cmLogos)
      .values({
        channelId,
        version: 1,
        status: 'draft',
        sourceRecordingId: rec.recordingId,
        storageId,
      })
      .returning();
    if (logo === undefined) throw new Error('準備');
    expect(await logoFilePath(db, logo.id, 'frame-r0-03.jpg')).toBe(
      `/srv/mirune/archive/main/cm-logos/${channelId}/${logo.id}/frame-r0-03.jpg`,
    );
    expect(await logoFilePath(db, logo.id, 'logo-a2.png')).not.toBeNull();
    expect(await logoFilePath(db, logo.id, `check-a2-${rec.recordId}-00-out.jpg`)).not.toBeNull();
    for (const bad of ['../x.jpg', 'frame-r0-03.png', 'logo.lgd', 'frame-r0-3.jpg']) {
      expect(await logoFilePath(db, logo.id, bad)).toBeNull();
    }
    expect(await logoFilePath(db, logo.id + 1000, 'logo-a2.png')).toBeNull();
  });
});

describe('確かめの1本の入れ替え（cm-detection.md §4.19）', () => {
  const SHOPPING = [{ lv1: 0x2, lv2: 0x4 }];
  const check = (recordId: number, matchRate: number, source = false) => ({
    recorder: RECORDER,
    recordId,
    programId: null,
    source,
    matchRate,
    durationMs: 30 * MIN,
    originPts: 0,
    segments: [],
    metrics: {},
  });

  async function readyLogo() {
    const source = await addRecording('時代劇', 600, 60, [{ lv1: 0x3 }]);
    const kept = await addRecording('アニメ', 300, 30, [{ lv1: 0x7 }]);
    const absent = await addRecording('朝の番組', 240, 30, [{ lv1: 0x2, lv2: 0x1 }]);
    const anime = await addRecording('別のアニメ', 120, 30, [{ lv1: 0x7 }]);
    const movie = await addRecording('映画', 60, 30, [{ lv1: 0x6 }]);
    await addRecording('生 ショッピング', 30, 30, SHOPPING);
    const [logo] = await db
      .insert(cmLogos)
      .values({
        channelId,
        version: 1,
        status: 'ready',
        verdict: 'caution',
        sourceRecordingId: source.recordingId,
        sourceProgramId: source.programId,
        frameWidth: 1920,
        frameHeight: 1080,
        lgd: Buffer.from('lgd'),
        lgdSha256: 'a'.repeat(64),
        checks: [
          check(source.recordId, 0.8, true),
          check(kept.recordId, 0.79),
          check(absent.recordId, 0),
        ],
        scan: {
          scenes: 4931,
          uniformScenes: 3631,
          overlapScenes: 3546,
          validPixels: 2246,
          meanOpacity: 0.25,
          backgroundThreshold: 12,
          cpuSec: 47,
          elapsedSec: 244,
          preview: 'logo-a1.png',
        },
        params: { attempt: 1, checkRun: { mode: 'initial', replacements: 2 } },
      })
      .returning();
    if (logo === undefined) throw new Error('準備');
    return { logo, source, kept, absent, anime, movie };
  }

  it('結果の確認では、判定の中身と入れ替えの候補（通販を除き、ジャンルの違う番組から）を返す', async () => {
    const { logo, kept, absent, anime, movie } = await readyLogo();
    const detail = await getLogo(db, logo.id, NOW);
    expect(detail).toMatchObject({
      uniformShare: 3631 / 4931,
      recheck: false,
      checkReplacements: 2,
      judgement: { verdict: 'caution', others: 1, absent: 1 },
    });
    expect(detail?.judgement.notes).toEqual(['uniform_background', 'few_others']);
    // 映画（解析に使った時代劇とジャンルが違い新しい）→ 別のアニメ。通販・確かめた録画は出さない
    expect(detail?.recheckCandidates.map((r) => r.recordingId)).toEqual([
      movie.recordingId,
      anime.recordingId,
    ]);
    expect(detail?.checkRecordings).toEqual([]);
    // ロゴが映っていた割合（局の一覧）は、ロゴが出ていない録画を外した低いほう
    await db.update(cmLogos).set({ status: 'active' }).where(eq(cmLogos.id, logo.id));
    const [channel] = await listCmSkipChannels(db);
    expect(channel?.active?.matchRate).toBe(0.79);
    expect(kept.recordId).toBeGreaterThan(0);
    expect(absent.recordId).toBeGreaterThan(0);
  });

  it('入れ替え：1本を外して控え、確かめ中にする。解析に使った録画・候補にない録画は断る', async () => {
    const { logo, source, kept, absent, anime } = await readyLogo();
    const ref = (recordingId: number) => ({ recordingId });
    expect(
      await startRecheck(
        db,
        logo.id,
        { from: ref(source.recordingId), to: ref(anime.recordingId) },
        NOW,
      ),
    ).toEqual({
      ok: false,
      error: 'bad_target',
    });
    expect(
      await startRecheck(
        db,
        logo.id,
        { from: ref(absent.recordingId), to: ref(kept.recordingId) },
        NOW,
      ),
    ).toEqual({
      ok: false,
      error: 'no_recording',
    });
    expect(
      await startRecheck(
        db,
        logo.id,
        { from: ref(absent.recordingId), to: ref(anime.recordingId) },
        NOW,
      ),
    ).toEqual({
      ok: true,
    });
    const [row] = await db.select().from(cmLogos).where(eq(cmLogos.id, logo.id));
    expect(row).toMatchObject({
      status: 'checking',
      verdict: null,
      params: {
        attempt: 1,
        // 古い項目（記録の番号だけ）は、録画の番号を引いて足し、記録の番号も残す
        checkExcluded: [
          { ...ref(absent.recordingId), recorder: RECORDER, recordId: absent.recordId },
        ],
        checkRun: { mode: 'recheck', replacements: 0, target: ref(anime.recordingId) },
      },
    });
    expect((row?.checks as { recordId: number }[]).map((c) => c.recordId)).toEqual([
      source.recordId,
      kept.recordId,
    ]);
    expect((await getLogo(db, logo.id, NOW))?.recheck).toBe(true);
    // 確かめ中は入れ替えられない
    expect(
      await startRecheck(
        db,
        logo.id,
        { from: ref(kept.recordingId), to: ref(anime.recordingId) },
        NOW,
      ),
    ).toEqual({
      ok: false,
      error: 'conflict',
    });

    // 中止すると、残りの結果で判定し直して結果の確認に戻る（下書きには戻さない）
    expect(await cancelLogo(db, logo.id)).toEqual({ ok: true });
    const back = await getLogo(db, logo.id, NOW);
    expect(back).toMatchObject({ status: 'ready', verdict: 'caution', recheck: false });
    // 外した録画は候補に戻らない
    expect(back?.recheckCandidates.map((r) => r.recordingId)).not.toContain(absent.recordingId);
  });

  it('作業中のロゴが局にほかにあれば、入れ替えない', async () => {
    const { logo, absent, anime } = await readyLogo();
    await db.insert(cmLogos).values({
      channelId,
      version: 2,
      status: 'draft',
      sourceRecordingId: anime.recordingId,
    });
    expect(
      await startRecheck(
        db,
        logo.id,
        { from: { recordingId: absent.recordingId }, to: { recordingId: anime.recordingId } },
        NOW,
      ),
    ).toEqual({ ok: false, error: 'conflict' });
  });
});

describe('予約で録ったDRからロゴを作る（cm-detection.md §4.28）', () => {
  /** 予約で録ったDR（放送画質がrecorded。ファイルが元、記録の番号はない） */
  async function addReserved(
    name: string,
    endedMinutesAgo: number,
    minutes = 30,
    over: {
      channelId?: number;
      path?: string | null;
      genres?: { lv1: number; lv2?: number }[];
    } = {},
  ) {
    sequence += 1;
    const recordedTo = new Date(NOW.getTime() - endedMinutesAgo * MIN);
    const recordedFrom = new Date(recordedTo.getTime() - minutes * MIN);
    const programId = 327380104070000 + sequence;
    await db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id: programId,
        mirakcProgramId: programId,
        channelId: over.channelId ?? channelId,
        eventId: sequence,
        startAt: recordedFrom,
        endAt: recordedTo,
        durationMs: minutes * MIN,
        name,
        genres: over.genres ?? [],
      });
    const [recording] = await db
      .insert(recordings)
      .values({ programId, origin: 'reservation', recordedFrom })
      .returning({ id: recordings.id });
    if (recording === undefined) throw new Error('準備');
    await db.insert(programMedia).values({
      programId,
      recordingId: recording.id,
      kind: 'broadcast',
      status: 'recorded',
      path:
        over.path === undefined ? `/srv/mirune/archive/main/reserved/${programId}.ts` : over.path,
      recordedFrom,
      recordedTo,
      durationMs: minutes * MIN,
      sizeBytes: 1_000_000,
    });
    return { programId, recordingId: recording.id };
  }

  it('ロゴを作れる録画に、ファイルのある予約で録ったDRが入る。ファイルのないもの・削除したもの・短いものは入らない', async () => {
    const reserved = await addReserved('ドラマ', 60);
    const timeshift = await addRecording('アニメ', 120);
    const noFile = await addReserved('変換済みのみ', 30, 30, { path: null });
    const deleted = await addReserved('削除した', 40);
    await db
      .update(programMedia)
      .set({ deletedAt: NOW })
      .where(eq(programMedia.recordingId, deleted.recordingId));
    await addReserved('短い', 20, 10);
    const list = await listLogoRecordings(db, channelId, NOW);
    expect(list.map((r) => r.recordingId)).toEqual([reserved.recordingId, timeshift.recordingId]);
    expect(list.map((r) => r.recordingId)).not.toContain(noFile.recordingId);
    // 画面に渡す形には、全録の記録の番号を含めない
    expect(Object.keys(list[0] ?? {}).sort()).toEqual([
      'durationMs',
      'name',
      'programId',
      'recordingId',
      'startAt',
    ]);
  });

  it('予約で録ったDRから下書きを作る。元の録画は録画の番号だけで指し、記録の番号は空', async () => {
    const reserved = await addReserved('ドラマ', 60);
    const created = await createLogo(
      db,
      { channelId, recordingId: reserved.recordingId },
      null,
      NOW,
    );
    if (!created.ok) throw new Error('作れなかった');
    const [row] = await db.select().from(cmLogos).where(eq(cmLogos.id, created.id));
    expect(row).toMatchObject({
      status: 'draft',
      sourceRecordingId: reserved.recordingId,
      sourceProgramId: reserved.programId,
    });
    expect((await getLogo(db, created.id))?.source).toEqual({
      recordingId: reserved.recordingId,
      programId: reserved.programId,
    });
  });

  it('全録の録画から作る下書きは、録画の番号でロゴの元の録画を指す', async () => {
    const rec = await addRecording('アニメ', 60);
    const created = await createLogo(db, { channelId, recordingId: rec.recordingId }, null, NOW);
    if (!created.ok) throw new Error('作れなかった');
    const [row] = await db.select().from(cmLogos).where(eq(cmLogos.id, created.id));
    expect(row).toMatchObject({
      sourceRecordingId: rec.recordingId,
    });
  });

  it('読み込んだロゴも、予約で録ったDRを元にできる', async () => {
    const reserved = await addReserved('ドラマ', 60);
    const w = 40;
    const h = 20;
    const bytes = writeLgd({
      name: 'SAMPLE',
      x: 1300,
      y: 60,
      w,
      h,
      fadeIn: 0,
      fadeOut: 0,
      start: 0,
      end: 0,
      pixels: new Int16Array(w * h * 6).fill(500),
    });
    const created = await importLogo(
      db,
      { channelId, recordingId: reserved.recordingId, index: 0 },
      { name: 'a.lgd', bytes },
      null,
      NOW,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect((await getLogo(db, created.id))?.source.recordingId).toBe(reserved.recordingId);
  });

  it('全録していない局も、予約で録ったDRがあれば、ロゴを作る局の一覧に入り、ロゴを作れる', async () => {
    const [bs] = await db
      .insert(channels)
      .values({
        networkId: 4,
        serviceId: 211,
        mirakcServiceId: 4 * 100000 + 211,
        name: 'BS11',
        type: 'BS',
        channel: 'BS01_1',
        transportGroup: 'BS01_1',
        timeshiftEnabled: false,
      })
      .returning();
    const [idle] = await db
      .insert(channels)
      .values({
        networkId: 4,
        serviceId: 222,
        mirakcServiceId: 4 * 100000 + 222,
        name: 'BS12',
        type: 'BS',
        channel: 'BS01_2',
        transportGroup: 'BS01_2',
        timeshiftEnabled: false,
      })
      .returning();
    if (bs === undefined || idle === undefined) throw new Error('準備');
    try {
      // 録画のない局は入らない
      expect((await listCmSkipChannels(db, NOW)).map((c) => c.name)).toEqual(['日テレ１']);
      expect(await createLogo(db, { channelId: idle.id, recordingId: 1 }, null, NOW)).toEqual({
        ok: false,
        error: 'not_found',
      });

      const onBs = await addReserved('BSの番組', 60, 30, { channelId: bs.id });
      expect((await listCmSkipChannels(db, NOW)).map((c) => c.name)).toEqual(['日テレ１', 'BS11']);
      expect((await listLogoRecordings(db, bs.id, NOW)).map((r) => r.recordingId)).toEqual([
        onBs.recordingId,
      ]);
      const created = await createLogo(
        db,
        { channelId: bs.id, recordingId: onBs.recordingId },
        null,
        NOW,
      );
      expect(created.ok).toBe(true);

      // ロゴがすでにある局は、全録をやめて予約の録画がなくなっても、一覧に残る
      await db.delete(cmLogos);
      await db.delete(programMedia);
      await db.insert(cmLogos).values({
        channelId: bs.id,
        version: 1,
        status: 'retired',
        frameWidth: 1440,
        frameHeight: 1080,
        lgd: Buffer.from('lgd'),
      });
      expect((await listCmSkipChannels(db, NOW)).map((c) => c.name)).toEqual(['日テレ１', 'BS11']);
    } finally {
      await db.delete(cmLogos);
      await db.delete(programMedia);
      await db.delete(recordings);
      await db.delete(programs);
      await db.delete(channels).where(eq(channels.id, bs.id));
      await db.delete(channels).where(eq(channels.id, idle.id));
    }
  });

  it('確かめの候補に予約で録ったDRが入り、入れ替えると録画の番号で控える。録画の番号だけの項目も読める', async () => {
    const source = await addRecording('時代劇', 600, 60, [{ lv1: 0x3 }]);
    const kept = await addRecording('アニメ', 300, 30, [{ lv1: 0x7 }]);
    const reserved = await addReserved('映画', 60, 30, { genres: [{ lv1: 0x6 }] });
    const [logo] = await db
      .insert(cmLogos)
      .values({
        channelId,
        version: 1,
        status: 'ready',
        verdict: 'caution',
        sourceRecordingId: source.recordingId,
        sourceProgramId: source.programId,
        frameWidth: 1920,
        frameHeight: 1080,
        lgd: Buffer.from('lgd'),
        lgdSha256: 'a'.repeat(64),
        // 新しい形（録画の番号あり）と、予約で録ったDRの項目（記録の番号なし）
        checks: [
          {
            recordingId: source.recordingId,
            recorder: RECORDER,
            recordId: source.recordId,
            programId: source.programId,
            source: true,
            matchRate: 0.8,
            durationMs: 60 * MIN,
            originPts: 0,
            segments: [],
            metrics: {},
          },
          {
            recordingId: kept.recordingId,
            programId: kept.programId,
            source: false,
            matchRate: 0,
            durationMs: 30 * MIN,
            originPts: 0,
            segments: [],
            metrics: {},
          },
        ],
        params: { attempt: 1, checkRun: { mode: 'initial', replacements: 0 } },
      })
      .returning();
    if (logo === undefined) throw new Error('準備');
    const detail = await getLogo(db, logo.id, NOW);
    expect(detail?.recheckCandidates.map((r) => r.recordingId)).toEqual([reserved.recordingId]);
    expect(detail?.checkRecordings.map((r) => [r.recordingId, r.name])).toEqual([
      [source.recordingId, '時代劇'],
      [kept.recordingId, 'アニメ'],
    ]);
    expect(
      await startRecheck(
        db,
        logo.id,
        { from: { recordingId: kept.recordingId }, to: { recordingId: reserved.recordingId } },
        NOW,
      ),
    ).toEqual({ ok: true });
    const [row] = await db.select().from(cmLogos).where(eq(cmLogos.id, logo.id));
    expect(row?.params).toMatchObject({
      checkExcluded: [{ recordingId: kept.recordingId }],
      checkRun: { mode: 'recheck', target: { recordingId: reserved.recordingId } },
    });
  });
});
