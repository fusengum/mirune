import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  keepOwners,
  keeps,
  keptBroadcastUsage,
  programMedia,
  programs,
  recordings,
  reservations,
  runMigrations,
  seed,
  storages,
  users,
} from '@mirune/shared/db';
import {
  getDownloadTarget,
  getPlaybackSource,
  getWatchTarget,
  getThumbnailPath,
  listProgramPage,
  loadProgramItems,
  PAGE_SIZE,
  programFacets,
} from './programs';
import { defaultProgramFilter } from './program-filter';
import { summarizeRow } from './program-row';
import { getProgramGapNote } from './program-timeline';
import { keepProgram, parseProgramId, unkeepProgram } from './keeps';
import {
  getDefaultResolution,
  getPreferCompatibility,
  setDefaultResolution,
  setPreferCompatibility,
} from './users';
import {
  type TestService,
  startTestPostgres,
  waitForLockWaiter,
  withRecording,
} from '@mirune/shared/testing';

/* 本物のPostgres（testcontainers）で、利用者の登録と録画一覧の問い合わせを確かめる */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 8 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

/** 試験用の利用者の行（ユーザーごとの行に当たる） */
async function addUser(
  login: string,
  displayName: string,
): Promise<{ id: number; displayName: string }> {
  const [row] = await db.insert(users).values({ login, displayName }).returning();
  if (row === undefined) throw new Error('利用者を作れなかった');
  return { id: row.id, displayName: row.displayName };
}

describe('互換性を優先する（利用者ごと）', () => {
  it('最初はオフ。保存した値は利用者ごとに別で、行がなければオフ', async () => {
    const a = await addUser('compa@example.com', 'A');
    const b = await addUser('compb@example.com', 'B');
    expect(await getPreferCompatibility(db, a.id)).toBe(false);
    await setPreferCompatibility(db, a.id, true);
    expect(await getPreferCompatibility(db, a.id)).toBe(true);
    expect(await getPreferCompatibility(db, b.id)).toBe(false);
    await setPreferCompatibility(db, a.id, false);
    expect(await getPreferCompatibility(db, a.id)).toBe(false);
    expect(await getPreferCompatibility(db, 999_999)).toBe(false);
  });
});

describe('既定の解像度（利用者ごと）', () => {
  it('最初は元の解像度（1080p）。選び直すと保存される', async () => {
    const user = await addUser('res@example.com', '解像度');
    expect(await getDefaultResolution(db, user.id)).toBe('1080p');
    await setDefaultResolution(db, user.id, '720p');
    expect(await getDefaultResolution(db, user.id)).toBe('720p');
  });

  it('利用者ごとに別の値を持つ', async () => {
    const a = await addUser('resa@example.com', 'A');
    const b = await addUser('resb@example.com', 'B');
    await setDefaultResolution(db, a.id, '480p');
    expect(await getDefaultResolution(db, a.id)).toBe('480p');
    expect(await getDefaultResolution(db, b.id)).toBe('1080p');
  });

  it('行がなければ元の解像度', async () => {
    expect(await getDefaultResolution(db, 999_999)).toBe('1080p');
  });

  it('決まっていない解像度はDBが拒む', async () => {
    const user = await addUser('resc@example.com', 'C');
    await expect(
      db.execute(sql`update users set default_resolution = '999p' where id = ${user.id}`),
    ).rejects.toThrow();
  });
});

describe('録画一覧の問い合わせ', () => {
  let storageId: number;
  let channelA: number;
  let channelB: number;
  const base = Date.parse('2026-11-01T12:00:00Z');

  async function addChannel(serviceId: number, name: string, sortOrder: number): Promise<number> {
    const [row] = await db
      .insert(channels)
      .values({
        networkId: 32736,
        serviceId,
        mirakcServiceId: 32736 * 100000 + serviceId,
        name,
        type: 'GR',
        channel: '27',
        transportGroup: 'GR27',
        sortOrder,
      })
      .returning({ id: channels.id });
    if (row === undefined) throw new Error('局を作れなかった');
    return row.id;
  }

  async function addProgram(
    id: number,
    channelId: number,
    name: string,
    startOffsetMin: number,
  ): Promise<void> {
    const startAt = new Date(base + startOffsetMin * 60_000);
    await db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id,
        mirakcProgramId: id,
        channelId,
        eventId: id % 65536,
        startAt,
        endAt: new Date(startAt.getTime() + 30 * 60_000),
        durationMs: 30 * 60_000,
        name,
      });
  }

  async function addMedia(
    programId: number,
    recordId: number,
    over: Partial<typeof programMedia.$inferInsert> = {},
  ): Promise<number> {
    const [row] = await db
      .insert(programMedia)
      .values(
        await withRecording(db, {
          programId,
          kind: 'converted',
          status: 'ready',
          quality: 'standard',
          storageId,
          path: `/srv/mirune/archive/server1/${programId}-${recordId}.ts`,
          durationMs: 29 * 60_000,
          mirakcRecorder: 'ch_x',
          mirakcRecordId: recordId,
          // 録画一覧に並ぶのは予約で録った番組と残した番組。ここでは予約の録画にして並べる
          origin: 'reservation',
          recordedFrom: new Date(base + recordId * 1000),
          ...over,
        }),
      )
      .returning({ id: programMedia.id });
    if (row === undefined) throw new Error('変換版を作れなかった');
    // 同じ記録の行を同じ録画に結ぶ（録画の番号は、書く側が付ける）
    return row.id;
  }

  beforeAll(async () => {
    const [storage] = await db
      .insert(storages)
      .values({ name: 'archive', kind: 'archive', path: '/srv/mirune/archive/server1' })
      .returning({ id: storages.id });
    if (storage === undefined) throw new Error('保存先を作れなかった');
    storageId = storage.id;
    channelA = await addChannel(1040, 'テレビA', 1);
    channelB = await addChannel(1056, 'テレビB', 2);

    // A：25番組（2ページに分かれる）。新しい順に25, 24, ... 1
    for (let i = 1; i <= 25; i += 1) {
      await addProgram(1000 + i, channelA, `A${i}`, i * 30);
      await addMedia(1000 + i, i, { thumbnailPath: i === 25 ? '/srv/mirune/archive/t.jpg' : null });
    }
    // B：変換済み1番組。そのほかに、変換済みでない番組を各種
    await addProgram(2001, channelB, 'B1', 5);
    await addMedia(2001, 100);
    await addProgram(2002, channelB, '変換待ち', 6);
    await addMedia(2002, 101, { status: 'queued', path: null });
    await addProgram(2003, channelB, '消えた番組', 7);
    await addMedia(2003, 102, { deletedAt: new Date(), status: 'deleted' });
    await addProgram(2004, channelB, '放送画質だけ', 8);
    await addMedia(2004, 103, { kind: 'broadcast', status: 'available', path: null });
    // 録画が途中で分かれた番組（変換版が2つ）。保存済み
    await addProgram(2005, channelB, '分かれた番組', 9);
    const later = await addMedia(2005, 201, { recordedFrom: new Date(base + 9_000_000) });
    const earlier = await addMedia(2005, 200, { recordedFrom: new Date(base + 8_000_000) });
    await db.insert(keeps).values({ programId: 2005 });
    // 持ち主は共通（NULL）。人を選ばない問い合わせにも残した番組として出す
    await db.insert(keepOwners).values({ programId: 2005, userId: null });
    expect(later).toBeGreaterThan(0);
    expect(earlier).toBeGreaterThan(0);
  });

  it('予約で録った番組は、自分の予約と作った人のいない予約のものだけを並べる', async () => {
    const haruka = await addUser('viewer:list-haruka', 'はるか');
    const sora = await addUser('viewer:list-sora', 'そら');
    const reserved = async (programId: number, recordId: number, createdBy: number | null) => {
      await addProgram(programId, channelB, `予約${programId}`, 40 + recordId);
      const mediaId = await addMedia(programId, recordId);
      const [reservation] = await db
        .insert(reservations)
        .values({
          programId,
          channelId: channelB,
          mode: 'tuner',
          backend: 'mirakc',
          status: 'finished',
          startAt: new Date(base),
          endAt: new Date(base + 1_800_000),
          createdBy,
        })
        .returning({ id: reservations.id });
      const [media] = await db
        .select({ recordingId: programMedia.recordingId })
        .from(programMedia)
        .where(eq(programMedia.id, mediaId));
      await db
        .update(recordings)
        .set({ reservationId: reservation?.id ?? null })
        .where(eq(recordings.id, media?.recordingId ?? 0));
    };
    await reserved(3001, 301, haruka.id);
    await reserved(3002, 302, sora.id);
    await reserved(3003, 303, null);
    try {
      const names = async (userId: number | null) =>
        (
          await listProgramPage(
            db,
            defaultProgramFilter({ channelId: channelB, reserved: true, page: 1 }),
            userId,
          )
        ).items
          .map((item) => item.name)
          // 予約の行がない予約の録画（EDCB）は共通として並ぶ。ここで追加した番組だけを比べる
          .filter((name) => name.startsWith('予約'));
      expect(await names(haruka.id)).toEqual(['予約3003', '予約3001']);
      expect(await names(sora.id)).toEqual(['予約3003', '予約3002']);
      expect(await names(null)).toEqual(['予約3003']);
    } finally {
      const added = sql`in (3001, 3002, 3003)`;
      await db.delete(programMedia).where(sql`${programMedia.programId} ${added}`);
      await db.delete(recordings).where(sql`${recordings.programId} ${added}`);
      await db.delete(reservations);
      await db.delete(programs).where(sql`${programs.id} ${added}`);
      await db.delete(users).where(sql`${users.id} in (${haruka.id}, ${sora.id})`);
    }
  });

  it('再生できる番組（変換済み、またはDRが残っている）だけを新しい順に出し、複数の変換版は並べる', async () => {
    const page = await listProgramPage(db, defaultProgramFilter({ channelId: channelB, page: 1 }));
    // 変換待ち・削除済みでDRもない番組は出さない。DRのみの番組は出す（変換済みの映像はなく、DRを持つ）
    expect(page.total).toBe(3);
    expect(page.items.map((item) => item.name)).toEqual(['分かれた番組', '放送画質だけ', 'B1']);
    const drOnly = page.items[1];
    expect(drOnly?.media).toEqual([]);
    expect(drOnly?.broadcast.map((b) => b.status)).toEqual(['available']);
    const split = page.items[0];
    expect(split?.kept).toBe(true);
    expect(split?.media.map((m) => m.recordedFrom?.getTime())).toEqual([
      base + 8_000_000,
      base + 9_000_000,
    ]);
    expect(page.items[2]?.kept).toBe(false);
  });

  it('局で絞らなければ全体を新しい順に、ページ送りで分ける', async () => {
    const first = await listProgramPage(db, defaultProgramFilter({ channelId: null, page: 1 }));
    expect(first.total).toBe(28);
    expect(first.pageCount).toBe(2);
    expect(first.items).toHaveLength(PAGE_SIZE);
    const second = await listProgramPage(db, defaultProgramFilter({ channelId: null, page: 2 }));
    expect(second.items).toHaveLength(28 - PAGE_SIZE);
    const times = [...first.items, ...second.items].map((item) => item.startAt.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
    // 範囲を超えたページは最後のページ
    expect(
      (await listProgramPage(db, defaultProgramFilter({ channelId: null, page: 99 }))).page,
    ).toBe(2);
  });

  it('サムネイルの有無を持つ', async () => {
    const page = await listProgramPage(db, defaultProgramFilter({ channelId: channelA, page: 1 }));
    expect(page.items[0]?.name).toBe('A25');
    expect(page.items[0]?.media[0]?.hasThumbnail).toBe(true);
    expect(page.items[1]?.media[0]?.hasThumbnail).toBe(false);
  });

  it('局ごとの番組数は再生できる番組だけを数える', async () => {
    const facets = await programFacets(db, defaultProgramFilter({ axis: 'channel' }));
    expect(facets.total).toBe(28);
    expect(facets.items).toEqual([
      { key: String(channelA), label: 'テレビA', count: 25 },
      { key: String(channelB), label: 'テレビB', count: 3 },
    ]);
  });

  it('再生できる実体だけを返す（変換待ち・削除済みはnull。放送画質が残っていれば再生できる）', async () => {
    const rows = await db
      .select({
        id: programMedia.id,
        programId: programMedia.programId,
        kind: programMedia.kind,
        mirakcRecordId: recordings.mirakcRecordId,
      })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId));
    const idOf = (programId: number, recordId: number) =>
      rows.find((r) => r.programId === programId && r.mirakcRecordId === recordId)?.id ?? 0;

    const ok = await getWatchTarget(db, idOf(2005, 200));
    expect(ok?.program.name).toBe('分かれた番組');
    expect(ok?.kept).toBe(true);
    expect(ok?.downloadParts).toHaveLength(2);
    // 線は番組のすべての録画を放送の時間で並べる（開いた録画の頭が線の頭）
    expect(ok?.timeline?.parts).toHaveLength(2);
    expect(ok?.timeline?.parts.map((p) => p.converted?.mediaId)).toEqual([
      idOf(2005, 200),
      idOf(2005, 201),
    ]);
    expect(ok?.converted?.mediaId).toBe(idOf(2005, 200));
    expect(ok?.broadcast).toBeNull();
    expect(ok?.sourceHeight).toBe(1080);

    for (const [programId, recordId] of [
      [2002, 101],
      [2003, 102],
    ] as const) {
      expect(await getWatchTarget(db, idOf(programId, recordId))).toBeNull();
    }
    expect(await getWatchTarget(db, 999_999)).toBeNull();

    // 放送画質だけが残っている番組：放送画質で再生できる（変換済みはない）
    const only = await getWatchTarget(db, idOf(2004, 103));
    expect(only?.converted).toBeNull();
    expect(only?.broadcast).toMatchObject({ mediaId: idOf(2004, 103), recording: false });
    expect(only?.thumbnailMediaId).toBeNull();
  });

  it('同じ記録の放送画質と変換済みは、どちらの番号から開いても両方が見つかる。上書きされた放送画質は出ない', async () => {
    await addProgram(2010, channelB, '両方ある番組', 20);
    // 録画は番組の始まりから（前から録れていると、頭が「番組の前」に回る）
    const recordedFrom = new Date(base + 20 * 60_000);
    const converted = await addMedia(2010, 300, { recordedFrom });
    const broadcast = await addMedia(2010, 300, {
      kind: 'broadcast',
      status: 'available',
      path: null,
      durationMs: 1_700_000,
      recordedFrom,
    });
    for (const id of [converted, broadcast]) {
      const target = await getWatchTarget(db, id);
      expect(target?.converted?.mediaId).toBe(converted);
      expect(target?.broadcast?.mediaId).toBe(broadcast);
      // 同じ記録なので、ほかの録画には数えない
      expect(target?.downloadParts).toHaveLength(1);
      expect(target?.timeline?.parts).toHaveLength(1);
      expect(target?.timeline?.parts[0]).toMatchObject({
        startSec: 0,
        trimHeadSec: 0,
        durationSec: 29 * 60,
        broadcast: { mediaId: broadcast },
        converted: { mediaId: converted },
      });
      expect(target?.timeline?.gaps).toEqual([]);
    }

    await addProgram(2011, channelB, '上書きされた', 21);
    const gone = await addMedia(2011, 301, {
      kind: 'broadcast',
      status: 'overwritten',
      path: null,
    });
    expect(await getWatchTarget(db, gone)).toBeNull();
    const keptConverted = await addMedia(2011, 302);
    expect((await getWatchTarget(db, keptConverted))?.broadcast).toBeNull();
  });

  it('線：どの録画の番号から開いても同じ線。録画がない区間を残し、DRのみ・変換済みのみ・両方が混ざる', async () => {
    // 30分の番組を3つの録画で録り、3分の空きがある。1つ目はDRのみ、2つ目は両方、3つ目は変換済みのみ
    await addProgram(2020, channelB, '分かれて混ざる番組', 40);
    const from = (sec: number) => new Date(base + 40 * 60_000 + sec * 1000);
    const drOnly = await addMedia(2020, 400, {
      kind: 'broadcast',
      status: 'available',
      path: null,
      recordedFrom: from(0),
      durationMs: 600_000,
    });
    const bothConverted = await addMedia(2020, 401, {
      recordedFrom: from(600),
      durationMs: 480_000,
    });
    const bothBroadcast = await addMedia(2020, 401, {
      kind: 'broadcast',
      status: 'available',
      path: null,
      recordedFrom: from(600),
      durationMs: 481_000,
    });
    const convertedOnly = await addMedia(2020, 402, {
      recordedFrom: from(1260),
      durationMs: 540_000,
    });
    for (const id of [drOnly, bothConverted, bothBroadcast, convertedOnly]) {
      const timeline = (await getWatchTarget(db, id))?.timeline;
      expect(timeline?.parts.map((p) => [p.startSec, p.durationSec])).toEqual([
        [0, 600],
        [600, 480],
        [1260, 540],
      ]);
      expect(timeline?.gaps).toEqual([{ startSec: 1080, endSec: 1260 }]);
      expect(timeline?.totalSec).toBe(1800);
      expect(timeline?.offsetMs).toBe(0);
      expect(timeline?.parts.map((p) => [p.broadcast?.mediaId, p.converted?.mediaId])).toEqual([
        [drOnly, undefined],
        [bothBroadcast, bothConverted],
        [undefined, convertedOnly],
      ]);
    }

    // プレーヤーに渡す線は、開いた録画1つ分だけ（頭が線の頭。録画の位置は録画の秒のまま）
    const open = (await getWatchTarget(db, convertedOnly))?.openTimeline;
    expect(open?.parts.map((p) => [p.startSec, p.durationSec, p.trimHeadSec])).toEqual([
      [0, 540, 0],
    ]);
    expect(open?.parts[0]?.converted?.mediaId).toBe(convertedOnly);
    expect(open?.gaps).toEqual([]);
    expect(open?.totalSec).toBe(540);
    expect(open?.offsetMs).toBe(1260_000);
  });

  it('ダウンロードの録画ごとの一覧：頭の早い順。線から外れた（前の録画にすっぽり入る）録画も入る', async () => {
    await addProgram(2021, channelB, 'すっぽり入る録画のある番組', 45);
    const from = (sec: number) => new Date(base + 45 * 60_000 + sec * 1000);
    const wide = await addMedia(2021, 410, { recordedFrom: from(0), durationMs: 1200_000 });
    const inner = await addMedia(2021, 411, { recordedFrom: from(300), durationMs: 120_000 });
    const target = await getWatchTarget(db, wide);
    // 線には広い録画だけ
    expect(target?.timeline?.parts.map((p) => p.converted?.mediaId)).toEqual([wide]);
    expect(target?.downloadParts.map((p) => p.converted)).toEqual([wide, inner]);
    expect(target?.downloadParts.map((p) => p.durationMs)).toEqual([1200_000, 120_000]);
    // すっぽり入る録画の番号から開いても、同じ線とダウンロードの一覧
    const fromInner = await getWatchTarget(db, inner);
    expect(fromInner?.timeline?.parts.map((p) => p.converted?.mediaId)).toEqual([wide]);
    expect(fromInner?.downloadParts).toHaveLength(2);
    expect(fromInner?.openTimeline.parts[0]?.converted?.mediaId).toBe(inner);
  });

  it('録画一覧の行：分かれた番組も1番組1行。印は番組全体でまとめ、どの録画から開いても同じ線', async () => {
    // 2つの録画。最初は高画質で期限が遅く、2つ目は標準で期限が早い。2つ目にだけDRが残る
    await addProgram(2022, channelB, '分かれて印をまとめる番組', 50);
    const from = (sec: number) => new Date(base + 50 * 60_000 + sec * 1000);
    const early = new Date(base + 10 * 86_400_000);
    const late = new Date(base + 20 * 86_400_000);
    const first = await addMedia(2022, 420, {
      quality: 'high',
      expiresAt: late,
      recordedFrom: from(0),
      durationMs: 600_000,
    });
    const second = await addMedia(2022, 421, {
      quality: 'standard',
      expiresAt: early,
      recordedFrom: from(720),
      durationMs: 1080_000,
    });
    const secondBroadcast = await addMedia(2022, 421, {
      kind: 'broadcast',
      status: 'available',
      path: null,
      recordedFrom: from(720),
      durationMs: 1080_000,
    });
    const [item] = await loadProgramItems(db, [2022]);
    expect(item?.media.map((m) => m.id)).toEqual([first, second]);
    expect(item?.broadcast.map((b) => b.id)).toEqual([secondBroadcast]);
    expect(item && summarizeRow(item)).toEqual({
      target: { mediaId: first, hasThumbnail: false },
      drOnly: false,
      recording: false,
      quality: 'high',
      expiresAt: early,
      cmSkip: false,
      headMissing: false,
      durationMs: 30 * 60_000,
    });
    // 番組の詳細の文は、再生画面のカードと同じ（録画がない区間のある番組だけ）
    expect(await getProgramGapNote(db, { id: 2022, startAt: from(0) })).toMatch(
      /^放送の途中で録画が中断したため、.*は録画がありません。$/,
    );
    expect(await getProgramGapNote(db, { id: 2005, startAt: new Date(base) })).toBeNull();
    // カードの画質は、開いた録画ではなく最初の録画のもの
    for (const id of [first, second, secondBroadcast]) {
      expect((await getWatchTarget(db, id))?.quality).toBe('high');
    }
  });

  it('録画中の番組：放送画質で再生でき、全長は番組の終わりまで', async () => {
    await addProgram(2012, channelB, '録画中', 25);
    const id = await addMedia(2012, 310, {
      kind: 'broadcast',
      status: 'recording',
      path: null,
      durationMs: 5 * 60_000,
      recordedFrom: new Date(base + 25 * 60_000),
    });
    const target = await getWatchTarget(db, id);
    expect(target?.broadcast).toMatchObject({ recording: true, durationMs: 30 * 60_000 });
    expect(target?.timeline).toMatchObject({ recording: true, totalSec: 30 * 60, offsetMs: 0 });
  });

  it('録画中の予約のファイル（recording_file）：録画中として再生でき、伸びるファイルの再生元になる。ダウンロードは録画中', async () => {
    await addProgram(2013, channelB, '録画中の予約', 26);
    const path = '/srv/mirune/archive/server1/reserve/2013.ts';
    const id = await addMedia(2013, 311, {
      kind: 'broadcast',
      status: 'recording_file',
      path,
      durationMs: null,
      recordedFrom: new Date(base + 26 * 60_000),
    });
    const target = await getWatchTarget(db, id);
    expect(target?.broadcast).toMatchObject({
      recording: true,
      stored: 'copy',
      durationMs: 30 * 60_000,
    });
    expect(target?.timeline).toMatchObject({ recording: true, totalSec: 30 * 60 });
    expect(await getPlaybackSource(db, id)).toMatchObject({
      kind: 'broadcast_copy',
      mediaId: id,
      path,
      growing: true,
    });
    expect((await getDownloadTarget(db, id))?.recording).toBe(true);
    // 録画一覧にも、録画中のまま並ぶ
    const page = await loadProgramItems(db, [2013], null);
    expect(page.map((p) => p.broadcast.map((b) => b.status))).toEqual([['recording_file']]);
  });

  it('変換待ちの変換版だけがある番組は、pendingがqueued。変換中が混じればconverting', async () => {
    await addProgram(2030, channelB, '変換待ちの番組', 27);
    await addMedia(2030, 440, { status: 'queued', path: null, durationMs: null });
    expect((await loadProgramItems(db, [2030], null))[0]).toMatchObject({
      media: [],
      pending: 'queued',
    });
    await addMedia(2030, 441, { status: 'encoding', path: null, durationMs: null });
    expect((await loadProgramItems(db, [2030], null))[0]?.pending).toBe('converting');
  });

  it('再生元はDBの値だけで決める：変換済みはファイル、放送画質は記録とリングのファイル', async () => {
    const [ring] = await db
      .insert(storages)
      .values({ name: 'ring', kind: 'ring', path: '/srv/mirune/ring/server1/' })
      .returning({ id: storages.id });
    await db
      .update(channels)
      .set({ ringStorageId: ring?.id ?? 0 })
      .where(eq(channels.id, channelB));
    const rows = await db
      .select({
        id: programMedia.id,
        programId: programMedia.programId,
        kind: programMedia.kind,
        mirakcRecordId: recordings.mirakcRecordId,
      })
      .from(programMedia)
      .innerJoin(recordings, eq(recordings.id, programMedia.recordingId));
    const idOf = (programId: number, recordId: number, kind: string) =>
      rows.find(
        (r) => r.programId === programId && r.mirakcRecordId === recordId && r.kind === kind,
      )?.id ?? 0;

    expect(await getPlaybackSource(db, idOf(2010, 300, 'converted'))).toEqual({
      kind: 'converted',
      mediaId: idOf(2010, 300, 'converted'),
      path: '/srv/mirune/archive/server1/2010-300.ts',
      sourceHeight: 1080,
      // 変換済みの再生も音声を変換し直すので、チャンネル数を渡す
      audioChannels: 2,
    });
    expect(await getPlaybackSource(db, idOf(2010, 300, 'broadcast'))).toEqual({
      kind: 'broadcast',
      mediaId: idOf(2010, 300, 'broadcast'),
      recorder: 'ch_x',
      recordId: 300,
      ring: {
        tsFile: `/srv/mirune/ring/server1/${32736 * 100000 + 1056}.ts`,
        dataFile: `/srv/mirune/ring/server1/${32736 * 100000 + 1056}.json`,
      },
      sourceHeight: 1080,
      audioChannels: 2,
    });
    // 上書きされた放送画質、変換待ちは再生元にならない
    expect(await getPlaybackSource(db, idOf(2011, 301, 'broadcast'))).toBeNull();
    expect(await getPlaybackSource(db, idOf(2002, 101, 'converted'))).toBeNull();
    expect(await getPlaybackSource(db, 999_999)).toBeNull();
    // 全録の録画先がない局は、リングの場所なし（APIで読む）
    await db.update(channels).set({ ringStorageId: null }).where(eq(channels.id, channelB));
    expect(await getPlaybackSource(db, idOf(2010, 300, 'broadcast'))).toMatchObject({
      kind: 'broadcast',
      ring: null,
    });
  });

  it('サムネイルの場所は再生できる変換版のものだけ', async () => {
    const [row] = await db.select().from(programMedia).where(eq(programMedia.programId, 1025));
    expect(await getThumbnailPath(db, row?.id ?? 0)).toBe('/srv/mirune/archive/t.jpg');
    expect(await getThumbnailPath(db, 999_999)).toBeNull();
  });
});

describe('保存（keeps）', () => {
  let channelId: number;
  let storageId: number;
  let alice: { id: number; displayName: string };
  let bob: { id: number; displayName: string };
  const start = Date.parse('2026-11-02T12:00:00Z');

  async function addProgram(id: number, status: 'ready' | 'expired' | 'deleted' | 'queued') {
    await db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id,
        mirakcProgramId: id,
        channelId,
        eventId: id % 65536,
        startAt: new Date(start),
        endAt: new Date(start + 30 * 60_000),
        durationMs: 30 * 60_000,
        name: `保存の番組${id}`,
      });
    const [media] = await db
      .insert(programMedia)
      .values(
        await withRecording(db, {
          programId: id,
          kind: 'converted',
          status,
          quality: 'standard',
          storageId,
          path: status === 'ready' ? `/srv/mirune/archive/keeps/${id}.ts` : null,
          mirakcRecorder: 'ch_keeps',
          mirakcRecordId: id,
          recordedFrom: new Date(start),
          deletedAt: status === 'expired' || status === 'deleted' ? new Date() : null,
        }),
      )
      .returning({ id: programMedia.id });
    if (media === undefined) throw new Error('変換版を作れなかった');
    return media.id;
  }

  beforeAll(async () => {
    const [storage] = await db
      .insert(storages)
      .values({ name: 'keeps', kind: 'archive', path: '/srv/mirune/archive/keeps' })
      .returning({ id: storages.id });
    const [channel] = await db
      .insert(channels)
      .values({
        networkId: 32736,
        serviceId: 1072,
        mirakcServiceId: 32736 * 100000 + 1072,
        name: '保存の局',
        type: 'GR',
        channel: '27',
        transportGroup: 'GR27',
        sortOrder: 9,
      })
      .returning({ id: channels.id });
    if (storage === undefined || channel === undefined) throw new Error('準備に失敗した');
    storageId = storage.id;
    channelId = channel.id;
    alice = await addUser('alice@example.com', 'Alice');
    bob = await addUser('bob@example.com', 'Bob');
  });

  it('残すと自分の持ち主の行が付き、録画一覧と再生に印が出る', async () => {
    const mediaId = await addProgram(3050, 'ready');
    const carol = await addUser('carol@example.com', 'Carol');
    expect(await keepProgram(db, 3050, carol)).toEqual({
      status: 'kept',
      alreadyKept: false,
      // 放送画質の実体がない番組は、残した時点で放送画質がない（残せなかった）
      broadcastCopy: 'missed',
      // 変換済みのある番組
      drOnly: false,
    });
    const filter = defaultProgramFilter({ channelId, page: 1 });
    const page = await listProgramPage(db, filter, carol.id);
    expect(page.items.find((item) => item.id === 3050)).toMatchObject({
      kept: true,
      keptMine: true,
      keptCommon: false,
      keptOthers: [],
    });
    expect(await getWatchTarget(db, mediaId, carol.id)).toMatchObject({
      kept: true,
      keptMine: true,
    });
  });

  it('持ち主は人ごと：ほかの人が残した番組は、自分には残していない番組として見え、録画一覧にも出ない。持ち主がいる間は守られる', async () => {
    const mediaId = await addProgram(3001, 'ready');
    expect(await keepProgram(db, 3001, alice)).toMatchObject({
      status: 'kept',
      alreadyKept: false,
    });
    // ほかの人が残しても、keepsの行は1つのまま。持ち主の行だけが増える
    expect(await keepProgram(db, 3001, bob)).toMatchObject({ status: 'kept', alreadyKept: false });
    expect(await keepProgram(db, 3001, bob)).toMatchObject({ status: 'kept', alreadyKept: true });
    expect(await db.select().from(keeps).where(eq(keeps.programId, 3001))).toHaveLength(1);
    expect(await db.select().from(keepOwners).where(eq(keepOwners.programId, 3001))).toHaveLength(
      2,
    );

    const filter = defaultProgramFilter({ channelId, page: 1 });
    const mine = await listProgramPage(db, filter, alice.id);
    expect(mine.items.find((item) => item.id === 3001)).toMatchObject({
      kept: true,
      keptMine: true,
      keptOthers: ['Bob'],
    });
    expect(await getWatchTarget(db, mediaId, bob.id)).toMatchObject({
      kept: true,
      keptOthers: ['Alice'],
    });

    // やめるのは自分の行だけ。ほかの人が残していれば番組は守られたまま（keepsの行が残る）
    expect(await unkeepProgram(db, 3001, alice.id)).toBe(true);
    expect(await db.select().from(keeps).where(eq(keeps.programId, 3001))).toHaveLength(1);
    const afterAlice = await listProgramPage(db, filter, alice.id);
    // 自分は残していない番組は、「残した番組」にも録画一覧にも出ない
    expect(afterAlice.items.find((item) => item.id === 3001)).toBeUndefined();
    const onlyKept = await listProgramPage(
      db,
      defaultProgramFilter({ channelId, page: 1, kept: true }),
      bob.id,
    );
    expect(onlyKept.items.map((item) => item.id)).toContain(3001);
    const aliceKept = await listProgramPage(
      db,
      defaultProgramFilter({ channelId, page: 1, kept: true }),
      alice.id,
    );
    expect(aliceKept.items.map((item) => item.id)).not.toContain(3001);
    // 最後の持ち主が外れたら、keepsの行も消える（自動削除の対象に戻る）
    expect(await unkeepProgram(db, 3001, bob.id)).toBe(true);
    expect(await db.select().from(keeps).where(eq(keeps.programId, 3001))).toHaveLength(0);
  });

  it('共通（持ち主NULL）の残した番組は、誰の録画一覧と再生にも出る。誰でも共通で残すのをやめられる', async () => {
    const mediaId = await addProgram(3010, 'ready');
    await db.insert(keeps).values({ programId: 3010 });
    await db.insert(keepOwners).values({ programId: 3010, userId: null });
    const filter = defaultProgramFilter({ channelId, page: 1 });
    for (const viewer of [alice, bob]) {
      const page = await listProgramPage(db, filter, viewer.id);
      expect(page.items.find((item) => item.id === 3010)).toMatchObject({
        kept: true,
        keptMine: false,
        keptCommon: true,
      });
      expect(await getWatchTarget(db, mediaId, viewer.id)).toMatchObject({
        kept: true,
        keptCommon: true,
      });
    }
    // 自分で残すと、共通の行は残したまま自分の行が足される
    expect(await keepProgram(db, 3010, alice)).toMatchObject({
      status: 'kept',
      alreadyKept: false,
    });
    expect(await unkeepProgram(db, 3010, alice.id)).toBe(true);
    expect(await db.select().from(keeps).where(eq(keeps.programId, 3010))).toHaveLength(1);
    // 共通の行を消すと、持ち主がいなくなって番組の守りも外れる
    expect(await unkeepProgram(db, 3010, null)).toBe(true);
    expect(await db.select().from(keeps).where(eq(keeps.programId, 3010))).toHaveLength(0);
  });

  it('保存を解除すると外れる。保存されていなくても何度でも成功する', async () => {
    await addProgram(3002, 'ready');
    await keepProgram(db, 3002, alice);
    expect(await unkeepProgram(db, 3002, alice.id)).toBe(true);
    expect(await unkeepProgram(db, 3002, alice.id)).toBe(false);
    const page = await listProgramPage(db, defaultProgramFilter({ channelId, page: 1 }), alice.id);
    // 全録だけの番組は、残すのをやめると録画一覧から外れる
    expect(page.items.find((item) => item.id === 3002)).toBeUndefined();
  });

  it('番組がなければnot_found、実体がすべて消えていればgone（保存しても残るものがない）', async () => {
    expect(await keepProgram(db, 999_999_999, alice)).toEqual({ status: 'not_found' });
    await addProgram(3003, 'expired');
    await addProgram(3004, 'deleted');
    expect(await keepProgram(db, 3003, alice)).toEqual({ status: 'gone' });
    expect(await keepProgram(db, 3004, alice)).toEqual({ status: 'gone' });
    expect(await db.select().from(keeps).where(eq(keeps.programId, 3003))).toHaveLength(0);
    // 変換待ちでも、まだ消えていないので保存できる
    await addProgram(3005, 'queued');
    expect((await keepProgram(db, 3005, alice)).status).toBe('kept');
  });

  it('自動削除が変換版の行を押さえている間に来た保存は、待ってから答える', async () => {
    const mediaId = await addProgram(3006, 'ready');
    let locked = (): void => undefined;
    const hasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release = (): void => undefined;
    const releasing = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deleting = db.transaction(async (tx) => {
      await tx
        .select({ id: programMedia.id })
        .from(programMedia)
        .where(eq(programMedia.programId, 3006))
        .for('update');
      locked();
      await releasing;
      await tx
        .update(programMedia)
        .set({ status: 'expired', deletedAt: new Date() })
        .where(eq(programMedia.id, mediaId));
    });
    await hasLock;
    let settled = false;
    const keeping = keepProgram(db, 3006, alice).finally(() => {
      settled = true;
    });
    // 保存が行のロックを待っているのを見てから、削除の側を終わらせる
    await waitForLockWaiter(db, () => settled);
    release();
    // 削除が先に終わるので、保存は「すでに消えている」と答え、keepsには入らない
    expect(await keeping).toEqual({ status: 'gone' });
    await deleting;
    expect(await db.select().from(keeps).where(eq(keeps.programId, 3006))).toHaveLength(0);
  });

  describe('放送画質も残す', () => {
    async function addBroadcast(
      programId: number,
      status: 'recording' | 'available' | 'overwritten' | 'copied' | 'detached',
      over: Partial<typeof programMedia.$inferInsert> = {},
    ): Promise<number> {
      const [media] = await db
        .insert(programMedia)
        .values(
          await withRecording(db, {
            programId,
            kind: 'broadcast',
            status,
            mirakcRecorder: 'ch_keeps',
            mirakcRecordId: programId,
            recordedFrom: new Date(start),
            recordedTo: new Date(start + 30 * 60_000),
            durationMs: 30 * 60_000,
            sizeBytes: 2_000_000_000,
            ...over,
          }),
        )
        .returning({ id: programMedia.id });
      if (media === undefined) throw new Error('放送画質を作れなかった');
      return media.id;
    }
    const stateOf = async (programId: number) =>
      (await db.select().from(keeps).where(eq(keeps.programId, programId)))[0];

    it('残すと、放送画質も残す印が付き、残っていればコピー待ち（録画中も）', async () => {
      await addProgram(3101, 'ready');
      await addBroadcast(3101, 'available');
      const result = await keepProgram(db, 3101, alice);
      expect(result).toMatchObject({ status: 'kept', broadcastCopy: 'pending' });
      expect(await stateOf(3101)).toMatchObject({ keepBroadcast: true, broadcastCopy: 'pending' });

      await addProgram(3102, 'queued');
      await addBroadcast(3102, 'recording');
      expect(await keepProgram(db, 3102, alice)).toMatchObject({ broadcastCopy: 'pending' });
    });

    it('残した時点で放送画質がすでに上書きされていれば、変換済みのみを残す（missed）', async () => {
      await addProgram(3103, 'ready');
      await addBroadcast(3103, 'overwritten');
      expect(await keepProgram(db, 3103, alice)).toMatchObject({
        status: 'kept',
        broadcastCopy: 'missed',
      });
      expect(await stateOf(3103)).toMatchObject({ keepBroadcast: true, broadcastCopy: 'missed' });
    });

    it('コピー済み、全録から外した局のリングに残っている放送画質も数える', async () => {
      await addProgram(3104, 'ready');
      await addBroadcast(3104, 'copied', { path: '/srv/mirune/archive/keeps/3104-broadcast.ts' });
      expect(await keepProgram(db, 3104, alice)).toMatchObject({ broadcastCopy: 'copied' });
      await addProgram(3105, 'ready');
      await addBroadcast(3105, 'detached');
      expect(await keepProgram(db, 3105, alice)).toMatchObject({ broadcastCopy: 'pending' });
    });

    it('放送画質だけが残っている番組も残せる（変換版が消えていても、放送画質があれば）', async () => {
      await addProgram(3106, 'expired');
      await addBroadcast(3106, 'available');
      expect((await keepProgram(db, 3106, alice)).status).toBe('kept');
    });

    it('再生画面の情報：コピー済みと全録から外した局の放送画質が再生できる。残した番組のコピーの状態も返す', async () => {
      const convertedId = await addProgram(3107, 'ready');
      const copyId = await addBroadcast(3107, 'copied', {
        path: '/srv/mirune/archive/keeps/3107-broadcast.ts',
      });
      await keepProgram(db, 3107, alice);
      const target = await getWatchTarget(db, convertedId, alice.id);
      expect(target).toMatchObject({
        kept: true,
        broadcastCopy: 'copied',
        broadcast: { mediaId: copyId, stored: 'copy', recording: false },
      });
      expect(await getPlaybackSource(db, copyId)).toMatchObject({
        kind: 'broadcast_copy',
        path: '/srv/mirune/archive/keeps/3107-broadcast.ts',
        durationSec: 1800,
      });

      const expiresAt = new Date(start + 2 * 86_400_000);
      await addProgram(3108, 'ready');
      const detachedId = await addBroadcast(3108, 'detached', {
        storageId,
        path: '/srv/mirune/ring/orphan/3273601024.ts.1794000000',
        dataPath: '/srv/mirune/ring/orphan/3273601024.json.1794000000',
        detachedAt: new Date(start),
        expiresAt,
      });
      const detached = await getWatchTarget(db, detachedId, alice.id);
      expect(detached?.broadcast).toMatchObject({
        mediaId: detachedId,
        stored: 'detached',
        availableUntil: expiresAt,
      });
      expect(await getPlaybackSource(db, detachedId)).toMatchObject({
        kind: 'broadcast_detached',
        recordId: 3108,
        ring: {
          tsFile: '/srv/mirune/ring/orphan/3273601024.ts.1794000000',
          dataFile: '/srv/mirune/ring/orphan/3273601024.json.1794000000',
        },
        sizeBytes: 2_000_000_000,
        durationSec: 1800,
      });
    });

    it('コピーを削除した（deleted_atが入った）放送画質は、再生できない', async () => {
      await addProgram(3109, 'ready');
      const gone = await addBroadcast(3109, 'overwritten', { deletedAt: new Date() });
      expect(await getPlaybackSource(db, gone)).toBeNull();
    });

    it('残している番組の放送画質の合計の容量', async () => {
      const usage = await keptBroadcastUsage(db);
      // 3104（コピー済み）と3107（コピー済み）が残している分
      expect(usage.kept).toMatchObject({ programs: 2, files: 2, bytes: 4_000_000_000 });
      expect(usage.pending.programs).toBeGreaterThanOrEqual(3);
      expect(usage.missed.programs).toBeGreaterThanOrEqual(2);
      expect(usage.released).toEqual({ programs: 0, files: 0, bytes: 0 });

      // 残すのをやめたコピーは、残している分から外れてreleasedに数える
      await unkeepProgram(db, 3104, alice.id);
      const after = await keptBroadcastUsage(db);
      expect(after.kept).toMatchObject({ programs: 1, bytes: 2_000_000_000 });
      expect(after.released).toEqual({ programs: 1, files: 1, bytes: 2_000_000_000 });
    });
  });

  it('番組番号は1以上の整数の数字だけ読む', () => {
    expect(parseProgramId('327380104010752')).toBe(327380104010752);
    for (const bad of ['', '0', '-1', '1.5', 'abc', '12345678901234567', '9999999999999999']) {
      expect(parseProgramId(bad)).toBeNull();
    }
  });
});
