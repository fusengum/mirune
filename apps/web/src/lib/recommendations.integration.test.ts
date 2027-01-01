import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Database,
  captures,
  channels,
  computeRecommendations,
  createDb,
  listLikedProgramIds,
  loadRecommendMaterial,
  programLikes,
  programMedia,
  programs,
  recommendationHidden,
  recommendationLogs,
  recommendationSnapshots,
  recordings,
  refreshRecommendationsIfStale,
  reservationRules,
  reservations,
  runMigrations,
  series,
  userKeywords,
  users,
  watchEvents,
  watchStates,
} from '@mirune/shared/db';
import { RECOMMEND_PARAMS, jstDay } from '@mirune/shared/domain';
import {
  type TestService,
  ensureTestViewer,
  startTestPostgres,
  withRecording,
} from '@mirune/shared/testing';
import {
  FREQUENT_ROWS,
  PICK_ROWS,
  loadRecommendations,
  loadSeriesSheet,
  recordShown,
} from './recommendations';
import { DELETE as restoreRoute } from '../app/api/recommendations/hidden/[id]/route';
import { POST as hideRoute } from '../app/api/recommendations/hidden/route';
import { DELETE as deleteLike, PUT as putLike } from '../app/api/programs/[programId]/like/route';
import { KEYWORD_LIMIT } from './recommend-messages';
import { addKeyword, deleteKeyword, listKeywords, updateKeyword } from './user-keywords';

/*
 * おすすめ・よく視聴する番組を、本物のPostgresで確かめる：計算結果の保存と、画面を開いたときの見せた記録（1日・番組ごとに1行）、開かれない番組の下げ方、記録が少ないときの並びと理由、
 * 開いたときに再生できなくなった・見始めた番組を外す、「よく視聴する」の段とシリーズの回の一覧、
 * 気になるキーワードの追加・変更・削除と「キーワードに一致」。
 */

const holder = vi.hoisted(() => ({ db: null as unknown as Database, userId: 0 }));
vi.mock('./db', () => ({ getDb: () => holder.db }));
vi.mock('./current-user', () => ({
  // -1はユーザーがいないとき
  getCurrentUser: () => Promise.resolve(holder.userId === -1 ? null : { id: holder.userId }),
}));

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

const DAY = 86_400_000;
const MINUTE = 60_000;
const NOW = new Date();
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId = 0;
let userId = 0;
let seq = 0;

async function addProgram(options: {
  name: string;
  daysAgo: number;
  lv1?: number;
  seriesId?: number;
  media?: boolean;
}): Promise<{ programId: number; mediaId: number | null }> {
  seq += 1;
  const id = 730_000_000_000 + seq;
  const startAt = ago(options.daysAgo);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: seq,
      startAt,
      endAt: new Date(startAt.getTime() + 30 * MINUTE),
      durationMs: 30 * MINUTE,
      name: options.name,
      genres: [{ lv1: options.lv1 ?? 5, lv2: 1 }],
      seriesId: options.seriesId ?? null,
    });
  if (options.media === false) return { programId: id, mediaId: null };
  const [row] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId: id,
        kind: 'converted',
        status: 'ready',
        quality: 'standard',
        path: `/srv/archive/${id}.mp4`,
        durationMs: 30 * MINUTE,
        mirakcRecorder: 'ch_x',
        mirakcRecordId: seq,
        recordedFrom: startAt,
        createdAt: startAt,
      }),
    )
    .returning({ id: programMedia.id });
  return { programId: id, mediaId: row?.id ?? null };
}

async function addSeries(name: string): Promise<number> {
  seq += 1;
  const [row] = await db
    .insert(series)
    .values({ key: `slot:test:${seq}`, name, channelId, basis: 'title_slot', normName: name })
    .returning({ id: series.id });
  return row?.id ?? 0;
}

async function watchCompleted(programId: number, at: Date) {
  await db.insert(watchEvents).values({
    userId,
    programId,
    entry: 'recommend',
    ending: 'completed',
    watchedMs: 30 * MINUTE,
    startedAt: at,
    updatedAt: at,
  });
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  holder.db = db;
  await runMigrations(db, migrationsFolder);
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1040,
      mirakcServiceId: 32736 * 100000 + 1040,
      name: 'テレビA',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      sortOrder: 1,
    })
    .returning({ id: channels.id });
  channelId = channel?.id ?? 0;
  const user = await ensureTestViewer(db);
  userId = user.id;
  holder.userId = userId;
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

beforeEach(async () => {
  holder.userId = userId;
  await db.delete(recommendationHidden);
  await db.delete(recommendationLogs);
  await db.delete(recommendationSnapshots);
  await db.delete(watchEvents);
  await db.delete(watchStates);
  await db.delete(userKeywords);
  await db.delete(programMedia);
  await db.delete(recordings);
  await db.delete(programs);
  await db.delete(series);
});

describe('おすすめの計算結果', () => {
  it('記録が少ないときはこのMiruneの記録によらない材料で並べ、1位は上の1本になる。理由と注記の元（personal=false）が付く', async () => {
    await addProgram({ name: 'ふつうの番組', daysAgo: 1 });
    await addProgram({ name: '[新]新しい番組', daysAgo: 1 });
    const data = await loadRecommendations(db, userId, NOW);
    expect(data.noPlayable).toBe(false);
    expect(data.fewRecords).toBe(true);
    expect(data.hero?.item.name).toBe('[新]新しい番組');
    expect(data.hero?.reason).toBe('新番組');
    expect(data.pick.map((r) => r.item.name)).toEqual(['ふつうの番組']);
  });

  it('再生できる番組がなければnoPlayable、結果は作らない', async () => {
    await addProgram({ name: '録画のない番組', daysAgo: 1, media: false });
    const data = await loadRecommendations(db, userId, NOW);
    expect(data.noPlayable).toBe(true);
    expect(data.hero).toBeNull();
    expect(await db.select().from(recommendationSnapshots)).toHaveLength(0);
  });

  it('計算だけでは見せた記録は付かない。画面を開いたとき、実際に並べた番組が1日・番組ごとに1行残る', async () => {
    for (let i = 0; i < 8; i += 1) await addProgram({ name: `番組${i}`, daysAgo: 1 });
    await computeRecommendations(db, userId, NOW);
    expect(await db.select().from(recommendationLogs)).toHaveLength(0);

    const data = await loadRecommendations(db, userId, NOW);
    await recordShown(db, userId, NOW, data);
    const rows = await db
      .select()
      .from(recommendationLogs)
      .where(eq(recommendationLogs.section, 'pick'))
      .orderBy(recommendationLogs.rank);
    // 上の大きな1本と、おすすめの段に並んだ本数（PICK_ROWS）
    expect(rows.map((r) => r.rank)).toEqual(Array.from({ length: PICK_ROWS + 1 }, (_, i) => i + 1));
    expect(rows[0]?.programId).toBe(data.hero?.item.id);
    expect(rows[0]?.reasonKind).toBeTruthy();
    expect(rows.every((r) => typeof r.explore === 'boolean')).toBe(true);
    // 点の付け方のバージョンは、計算した結果のものを残す
    expect(rows.every((r) => r.paramsVersion === RECOMMEND_PARAMS.version)).toBe(true);

    // 同じ日に開き直しても足さない
    await recordShown(db, userId, new Date(NOW.getTime() + 60_000), data);
    expect(await db.select().from(recommendationLogs)).toHaveLength(rows.length);
  });

  it('見せた日が続いても開かれなかった番組は点が下がり、おすすめから開いた番組は、開いた日までを数えない', async () => {
    const a = await addProgram({ name: '開かれない番組', daysAgo: 1 });
    const b = await addProgram({ name: '開かれた番組', daysAgo: 1 });
    const c = await addProgram({ name: '出ていない番組', daysAgo: 1 });
    for (let d = 1; d <= 4; d += 1) {
      const day = jstDay(ago(d));
      await db.insert(recommendationLogs).values(
        [a, b].map((p, i) => ({
          userId,
          programId: p.programId,
          day,
          rank: i + 1,
          score: 0,
          reasonKind: 'other',
          section: 'pick',
        })),
      );
    }
    // 「よく視聴する」の段に並んだ記録は、おすすめの開かれない日数には数えない
    await db.insert(recommendationLogs).values({
      userId,
      programId: c.programId,
      day: jstDay(ago(1)),
      rank: 1,
      score: 0,
      reasonKind: 'frequent',
      section: 'frequent',
    });
    // 開かれた番組（おすすめから再生した。途中で止めて見終わってはいない）
    await db.insert(watchEvents).values({
      userId,
      programId: b.programId,
      entry: 'recommend',
      ending: 'partial',
      watchedMs: 0,
      startedAt: ago(2),
      updatedAt: ago(2),
    });
    const { candidates } = await loadRecommendMaterial(db, { userId, at: NOW, live: true });
    const days = new Map(candidates.map((x) => [x.programId, x.ignoredDays]));
    expect(days.get(a.programId)).toBe(4);
    // 2日前に開いた：そのあとに出た1日（昨日）のみ数える
    expect(days.get(b.programId)).toBe(1);
    expect(days.get(c.programId)).toBe(0);
    const data = await loadRecommendations(db, userId, NOW);
    const order = [...(data.hero === null ? [] : [data.hero]), ...data.pick].map(
      (r) => r.item.name,
    );
    expect(order.indexOf('開かれない番組')).toBeGreaterThan(order.indexOf('出ていない番組'));
  });

  it('過去の回の行が消えた毎週の番組を、初めて見てから10日を過ぎていれば単発と見なさない', async () => {
    const weekly = await addSeries('毎週の番組');
    await db
      .update(series)
      .set({ createdAt: ago(20) })
      .where(eq(series.id, weekly));
    const fresh = await addSeries('新しい番組');
    const a = await addProgram({ name: '毎週の番組', daysAgo: 1, seriesId: weekly });
    const b = await addProgram({ name: '新しい番組', daysAgo: 1, seriesId: fresh });
    const { candidates } = await loadRecommendMaterial(db, { userId, at: NOW, live: true });
    const episodes = new Map(candidates.map((x) => [x.programId, x.episodes]));
    expect(episodes.get(a.programId)).toBe(2);
    expect(episodes.get(b.programId)).toBe(1);
  });

  it('開いたときに、再生できなくなった番組と、見始めた番組は外す', async () => {
    const a = await addProgram({ name: 'A番組', daysAgo: 1 });
    const b = await addProgram({ name: 'B番組', daysAgo: 1 });
    const c = await addProgram({ name: 'C番組', daysAgo: 1 });
    await computeRecommendations(db, userId, NOW);
    const names = async () => {
      const data = await loadRecommendations(db, userId, NOW);
      return [...(data.hero === null ? [] : [data.hero]), ...data.pick].map((r) => r.item.name);
    };
    expect((await names()).sort()).toEqual(['A番組', 'B番組', 'C番組']);
    // 上書きされて再生できなくなった番組と、見始めた番組（続きから見るに出る）
    await db
      .update(programMedia)
      .set({ deletedAt: new Date() })
      .where(eq(programMedia.id, a.mediaId ?? 0));
    await db
      .insert(watchStates)
      .values({ userId, programId: b.programId, positionMs: 20 * MINUTE, finished: false });
    expect(await names()).toEqual(['C番組']);
    expect(c.programId).toBeGreaterThan(0);
  });

  it('作り直しは、結果がなければ計算し、新しければ計算しない', async () => {
    await addProgram({ name: '番組', daysAgo: 1 });
    expect(await refreshRecommendationsIfStale(db, userId, NOW)).toBe(true);
    expect(await refreshRecommendationsIfStale(db, userId, new Date(NOW.getTime() + 60_000))).toBe(
      false,
    );
    expect(
      await refreshRecommendationsIfStale(db, userId, new Date(NOW.getTime() + 31 * MINUTE)),
    ).toBe(true);
  });
});

describe('手応えは人ごと', () => {
  it('予約・毎回予約・キャプチャは、その人が作ったものだけを手応えにする', async () => {
    const seriesId = await addSeries('ふたりのドラマ');
    const { programId, mediaId } = await addProgram({
      name: 'ふたりのドラマ',
      daysAgo: 2,
      seriesId,
    });
    const [other] = await db
      .insert(users)
      .values({ login: 'other-viewer-material', displayName: 'ほかの人' })
      .returning({ id: users.id });
    const otherId = other?.id ?? 0;
    const responsesOf = async (viewerId: number) =>
      (await loadRecommendMaterial(db, { userId: viewerId, at: NOW, live: true })).units.find(
        (u) => u.key === `series:${seriesId}`,
      )?.responses.length ?? 0;
    try {
      await db.insert(reservations).values({
        programId,
        channelId,
        mode: 'tuner',
        backend: 'mirakc',
        status: 'finished',
        startAt: ago(2),
        endAt: new Date(ago(2).getTime() + 30 * MINUTE),
        createdBy: otherId,
        createdAt: ago(1),
      });
      await db.insert(reservationRules).values({
        kind: 'series',
        seriesId,
        createdBy: otherId,
        createdAt: ago(1),
      });
      await db.insert(captures).values({
        programId,
        mediaId,
        userId: otherId,
        lineSec: 10,
        recordSec: 10,
        variant: 'converted',
        fileName: 'material-other.jpg',
        width: 1920,
        height: 1080,
        sizeBytes: 1000,
        title: 'ふたりのドラマ',
        channelName: 'テレビA',
        programStartAt: ago(2),
        createdAt: ago(1),
      });
      // ほかの人が作ったものは、この人の手応えにならない
      expect(await responsesOf(userId)).toBe(0);
      expect(await responsesOf(otherId)).toBeGreaterThan(0);
    } finally {
      await db.delete(captures);
      await db.delete(reservations);
      await db.delete(reservationRules);
      await db.delete(users).where(eq(users.id, otherId));
    }
  });
});

describe('「よく視聴する」の段とシリーズの回の一覧', () => {
  it('違う回を2回以上視聴したシリーズのみが、視聴した回の数つきで出る。1回だけなら出ず、出るシリーズの回はおすすめに重ねない', async () => {
    const drama = await addSeries('連続ドラマ');
    const eps = [];
    for (let i = 0; i < 4; i += 1) {
      eps.push(
        await addProgram({
          name: `連続ドラマ 第${i + 1}話`,
          daysAgo: 28 - i * 7,
          lv1: 3,
          seriesId: drama,
        }),
      );
    }
    await watchCompleted(eps[0]?.programId ?? 0, ago(18));
    // 1回だけなら、「よく視聴するシリーズ」には出ない
    expect((await loadRecommendations(db, userId, NOW)).frequent).toEqual([]);
    await watchCompleted(eps[1]?.programId ?? 0, ago(11));
    await computeRecommendations(db, userId, NOW);
    const data = await loadRecommendations(db, userId, NOW);
    expect(data.frequent.map((f) => f.title)).toEqual(['よく視聴するドラマ']);
    const rows = data.frequent[0]?.rows ?? [];
    expect(rows.map((r) => [r.name, r.playableCount, r.viewedCount])).toEqual([
      ['連続ドラマ', 4, 2],
    ]);
    expect(rows[0]?.alwaysKeep).toBe(false);
    // 出るシリーズの回は、おすすめに出ない
    const picks = [...(data.hero === null ? [] : [data.hero]), ...data.pick];
    expect(picks.filter((r) => r.item.name.startsWith('連続ドラマ'))).toEqual([]);
    expect(FREQUENT_ROWS).toBeGreaterThan(0);
  });

  it('回の一覧は新しい順で全録のみの回も並び、続きから見るは見終わっていない最も古い回', async () => {
    const drama = await addSeries('連続ドラマ');
    const e1 = await addProgram({ name: '連続ドラマ 第1話', daysAgo: 21, lv1: 3, seriesId: drama });
    const e2 = await addProgram({ name: '連続ドラマ 第2話', daysAgo: 14, lv1: 3, seriesId: drama });
    const e3 = await addProgram({ name: '連続ドラマ 第3話', daysAgo: 7, lv1: 3, seriesId: drama });
    await addProgram({
      name: '連続ドラマ 録画なし',
      daysAgo: 3,
      lv1: 3,
      seriesId: drama,
      media: false,
    });
    await db
      .insert(watchStates)
      .values({ userId, programId: e1.programId, positionMs: 0, finished: true });
    const sheet = await loadSeriesSheet(db, [drama], userId);
    expect(sheet?.episodes.map((e) => e.programId)).toEqual([
      e3.programId,
      e2.programId,
      e1.programId,
    ]);
    expect(sheet?.resume?.mediaId).toBe(e2.mediaId);
    expect(sheet?.targetProgramId).toBe(e3.programId);
    expect(sheet?.alwaysKeep).toBe(false);
    expect(sheet?.meta).toContain('テレビA');
  });
});

describe('気になるキーワード', () => {
  it('追加・変更・削除ができ、空・長すぎ・重複・個数の上限は断る', async () => {
    const added = await addKeyword(db, userId, '  ラーメン ');
    expect(added.status).toBe('ok');
    expect(await addKeyword(db, userId, '')).toEqual({ status: 'error', error: 'empty' });
    expect(await addKeyword(db, userId, 'あ'.repeat(41))).toEqual({
      status: 'error',
      error: 'too_long',
    });
    // 全角・大文字小文字の違いも同じとみなす
    expect(await addKeyword(db, userId, 'ラーメン')).toEqual({
      status: 'error',
      error: 'duplicate',
    });
    const second = await addKeyword(db, userId, 'ＮＨＫ');
    expect(await addKeyword(db, userId, 'nhk')).toEqual({ status: 'error', error: 'duplicate' });
    if (added.status !== 'ok' || second.status !== 'ok') throw new Error('追加に失敗');

    expect(await updateKeyword(db, userId, second.keyword.id, 'ラーメン')).toEqual({
      status: 'error',
      error: 'duplicate',
    });
    const renamed = await updateKeyword(db, userId, added.keyword.id, '温泉');
    expect(renamed).toEqual({ status: 'ok', keyword: { id: added.keyword.id, keyword: '温泉' } });
    expect(await updateKeyword(db, userId, 999_999, 'x')).toEqual({
      status: 'error',
      error: 'not_found',
    });

    await deleteKeyword(db, userId, second.keyword.id);
    await deleteKeyword(db, userId, second.keyword.id); // 何度呼んでも同じ
    expect((await listKeywords(db, userId)).map((k) => k.keyword)).toEqual(['温泉']);

    for (let i = 0; i < KEYWORD_LIMIT - 1; i += 1) await addKeyword(db, userId, `語${i}`);
    expect(await addKeyword(db, userId, '超える語')).toEqual({ status: 'error', error: 'limit' });
  });

  it('再生できる番組から番組情報で探し、見終わった番組は外す。一致がなければ空', async () => {
    await addProgram({ name: '町中華めぐり', daysAgo: 2 });
    const done = await addProgram({ name: '駅前ラーメン特集', daysAgo: 1 });
    await addProgram({ name: '録画のないラーメン番組', daysAgo: 1, media: false });
    await addKeyword(db, userId, 'ラーメン');
    await addKeyword(db, userId, '将棋');
    await addKeyword(db, userId, '町中華');
    await db
      .insert(watchStates)
      .values({ userId, programId: done.programId, positionMs: 0, finished: true });
    const { keyword } = await loadRecommendations(db, userId, NOW);
    // 「ラーメン」は番組名に含む2本のうち録画があるのは1本（見終わった）、「町中華」が1本
    expect(keyword.rows.map((r) => [r.item.name, r.note])).toEqual([
      ['町中華めぐり', '「町中華」番組情報'],
    ]);
    expect(Object.fromEntries(keyword.keywords.map((k) => [k.keyword, k.matchCount]))).toEqual({
      ラーメン: 1,
      将棋: 0,
      町中華: 1,
    });
  });
});

describe('おすすめに出さない', () => {
  const post = (body: unknown) =>
    new Request('http://localhost/api/recommendations/hidden', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const hide = (programId: number) => hideRoute(post({ programId }));
  const restore = (id: number) =>
    restoreRoute(new Request('http://localhost/x', { method: 'DELETE' }), {
      params: Promise.resolve({ id: String(id) }),
    });
  const pickIds = async () => {
    const data = await loadRecommendations(db, userId, NOW);
    return [...(data.hero === null ? [] : [data.hero]), ...data.pick].map((r) => r.item.id);
  };

  it('シリーズごとに外れ、画面のデータと結果の両方からその場で消えて次の番組が入る。戻すと元に戻る', async () => {
    const a1 = await addProgram({
      name: 'あの番組',
      daysAgo: 3,
      seriesId: await addSeries('あの番組'),
    });
    const others = [];
    for (let i = 0; i < 7; i += 1)
      others.push(await addProgram({ name: `別の番組${i}`, daysAgo: 1 }));
    await computeRecommendations(db, userId, NOW);
    expect(await pickIds()).toContain(a1.programId);
    const before = await pickIds();

    const response = await hide(a1.programId);
    expect(response.status).toBe(201);
    const { id, name } = (await response.json()) as { id: number; name: string };
    expect(name).toBe('あの番組');

    const after = await pickIds();
    expect(after).not.toContain(a1.programId);
    // 1本消えた分、次の順位の番組が入る（元から数が足りていたときは同じ本数）
    expect(after.length).toBe(Math.min(before.length, 7));
    const snap = await db.select().from(recommendationSnapshots);
    expect(JSON.stringify(snap[0]?.items)).not.toContain(String(a1.programId));

    const data = await loadRecommendations(db, userId, NOW);
    expect(data.hidden).toEqual([{ id, name: 'あの番組', meta: 'テレビA\u3000シリーズ' }]);

    expect((await restore(id)).status).toBe(200);
    expect((await restore(id)).status).toBe(200);
    expect(await pickIds()).toContain(a1.programId);
    expect((await loadRecommendations(db, userId, NOW)).hidden).toEqual([]);
  });

  it('同じ局・同じ名前の別のシリーズもまとめて外れ、外した記録は1つのまま。シリーズのない番組はその番組のみ', async () => {
    const s1 = await addSeries('深夜の音楽');
    const s2 = await addSeries('深夜の音楽');
    const p1 = await addProgram({ name: '深夜の音楽', daysAgo: 3, seriesId: s1 });
    const p2 = await addProgram({ name: '深夜の音楽', daysAgo: 2, seriesId: s2 });
    const single = await addProgram({ name: '単発の特番', daysAgo: 1 });
    const rest = await addProgram({ name: 'のこりの番組', daysAgo: 1 });

    const first = (await (await hide(p1.programId)).json()) as { id: number };
    expect(await pickIds()).not.toContain(p1.programId);
    expect(await pickIds()).not.toContain(p2.programId);
    // もう一方のシリーズで押しても、同じ記録を返す
    const second = (await (await hide(p2.programId)).json()) as { id: number };
    expect(second.id).toBe(first.id);
    expect(await db.select().from(recommendationHidden)).toHaveLength(1);

    await hide(single.programId);
    const ids = await pickIds();
    expect(ids).not.toContain(single.programId);
    expect(ids).toContain(rest.programId);
    const { hidden } = await loadRecommendations(db, userId, NOW);
    expect(hidden.map((h) => h.meta)).toEqual(['テレビA\u3000シリーズ', 'テレビA']);
  });

  it('外した記録は人ごと。別の人が外しても、ほかの人のおすすめは変わらない', async () => {
    const target = await addProgram({ name: 'ふたりで見る番組', daysAgo: 2 });
    for (let i = 0; i < 3; i += 1) await addProgram({ name: `番組${i}`, daysAgo: 1 });
    const [other] = await db
      .insert(users)
      .values({ login: 'other-viewer', displayName: 'ほかの人' })
      .returning({ id: users.id });
    holder.userId = other?.id ?? 0;
    expect((await hide(target.programId)).status).toBe(201);

    expect((await loadRecommendations(db, other?.id ?? 0, NOW)).hidden).toHaveLength(1);
    expect(await pickIds()).toContain(target.programId);
    expect((await loadRecommendations(db, userId, NOW)).hidden).toEqual([]);
    await db.delete(users).where(eq(users.id, other?.id ?? 0));
  });

  it('番組がなければ404、番組の番号が正しくなければ400', async () => {
    expect((await hide(999_999_999_999)).status).toBe(404);
    expect((await hideRoute(post({}))).status).toBe(400);
    expect((await hideRoute(post({ programId: 'abc' }))).status).toBe(400);
  });
});

describe('スキ', () => {
  const ctx = (programId: number | string) => ({
    params: Promise.resolve({ programId: String(programId) }),
  });
  const like = (programId: number | string) =>
    putLike(new Request('http://localhost/x', { method: 'PUT' }), ctx(programId));
  const unlike = (programId: number | string) =>
    deleteLike(new Request('http://localhost/x', { method: 'DELETE' }), ctx(programId));

  it('押すとおすすめをその場で作り直し、同じシリーズの新しい回の理由が「スキした番組と同じシリーズ」になる。段にも並ぶ', async () => {
    const seriesId = await addSeries('スキな番組');
    const seen = await addProgram({ name: 'スキな番組', daysAgo: 8, seriesId });
    const next = await addProgram({ name: 'スキな番組', daysAgo: 1, seriesId });
    for (let i = 0; i < 6; i += 1) await addProgram({ name: `ほかの番組${i}`, daysAgo: 1 });
    await watchCompleted(seen.programId, ago(7));
    await computeRecommendations(db, userId, NOW);

    expect((await like(seen.programId)).status).toBe(200);
    // 2回押しても有効な行は1つ
    expect((await like(seen.programId)).status).toBe(200);
    const data = await loadRecommendations(db, userId, NOW);
    expect(data.liked.map((i) => i.id)).toEqual([seen.programId]);
    expect(data.liked[0]?.liked).toBe(true);
    const rows = [...(data.hero === null ? [] : [data.hero]), ...data.pick];
    const row = rows.find((r) => r.item.id === next.programId);
    expect(row?.reason).toBe('スキした番組と同じシリーズ');
    expect(row?.reasonKind).toBe('liked');
  });

  it('もう一度押すと外れ、外した記録は残る。付け直すと新しい行になる。人ごとに分かれる', async () => {
    const p = await addProgram({ name: '番組', daysAgo: 1 });
    await like(p.programId);
    expect((await unlike(p.programId)).status).toBe(200);
    // 付けていなくても成功
    expect((await unlike(p.programId)).status).toBe(200);
    expect((await loadRecommendations(db, userId, NOW)).liked).toEqual([]);
    await like(p.programId);
    const rows = await db
      .select()
      .from(programLikes)
      .where(eq(programLikes.programId, p.programId));
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.removedAt === null)).toHaveLength(1);
    expect(await listLikedProgramIds(db, userId + 1_000)).toEqual([]);
  });

  it('再生できなくなった番組も「スキした番組」に残り、外せる', async () => {
    const p = await addProgram({ name: '消えた番組', daysAgo: 1, media: false });
    await like(p.programId);
    expect((await loadRecommendations(db, userId, NOW)).liked.map((i) => i.id)).toEqual([
      p.programId,
    ]);
  });

  it('番組がなければ404、番号が正しくなければ400、ユーザーがいなければ401', async () => {
    expect((await like(999_999_999_999)).status).toBe(404);
    expect((await like('abc')).status).toBe(400);
    expect((await unlike('abc')).status).toBe(400);
    holder.userId = -1;
    expect((await like(1)).status).toBe(401);
    expect((await unlike(1)).status).toBe(401);
  });
});
