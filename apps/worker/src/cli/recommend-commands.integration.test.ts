import { ensureTestViewer, withRecording } from '@mirune/shared/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  createViewer,
  hideRecommendation,
  keepOwners,
  keeps,
  likeProgram,
  loadFirstPlays,
  loadRecommendMaterial,
  programLikes,
  programMedia,
  programs,
  recommendationLogs,
  resetWordIndexCache,
  reservationRules,
  reservations,
  series,
  unlikeProgram,
  users,
  watchEvents,
} from '@mirune/shared/db';
import { RECOMMEND_PARAMS, type WordIndex, recommend } from '@mirune/shared/domain';
import { type World, startWorld } from '../testing/world';
import { parseAdminArgs } from './args';
import { runCommand } from './commands';

/*
 * recommend show／recommend evalの結合テスト：本物のPostgresに、見た番組・見ていない番組を置いて、
 * 候補の選び方（見たものを外す、通販を外す）、点の付き方、オフライン評価の読み出しを確かめる。
 */

const DAY = 86_400_000;
const NOW = new Date('2026-11-20T03:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

let world: World;
let output: string[];

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
  resetWordIndexCache();
  output = [];
});

async function run(argv: string[]): Promise<string> {
  output = [];
  await runCommand(parseAdminArgs(argv), {
    db: world.db,
    mirakcADir: '/nonexistent/a',
    mirakcBDir: '/nonexistent/b',
    print: (line) => output.push(line),
    now: () => NOW,
  });
  return output.join('\n');
}

/** 番組と変換版を置く。実体は、放送の開始に作られたことにする（過去の日の状態を作れるように） */
async function addProgram(options: {
  name: string;
  daysAgo: number;
  lv1: number;
  lv2?: number;
}): Promise<number> {
  const startAt = ago(options.daysAgo);
  const { programId, mediaId } = await world.addConverted({
    name: options.name,
    recordedFrom: startAt,
  });
  await world.db
    .update(programs)
    .set({ genres: [{ lv1: options.lv1, lv2: options.lv2 ?? 1 }] })
    .where(eq(programs.id, programId));
  await world.db
    .update(programMedia)
    .set({ createdAt: startAt })
    .where(eq(programMedia.id, mediaId));
  return programId;
}

async function watch(
  programId: number,
  at: Date,
  ending: 'completed' | 'partial' | 'marked_watched',
  entry: 'programs' | 'recommend' = 'programs',
  watchedMs = ending === 'completed' ? 3_600_000 : 0,
) {
  const user = await ensureTestViewer(world.db);
  await world.db.insert(watchEvents).values({
    userId: user.id,
    programId,
    entry,
    ending,
    watchedMs,
    lastPositionMs: 0,
    startedAt: at,
    updatedAt: at,
  });
}

/** 予約の行（録画は別にaddReservedMediaで結ぶ）。ruleIdはキーワードの毎回予約から作った予約に */
async function reserve(programId: number, createdBy: number | null, ruleId?: number) {
  const [row] = await world.db
    .insert(reservations)
    .values({
      programId,
      channelId: world.channelId,
      mode: 'tuner',
      backend: 'mirakc',
      status: 'finished',
      createdBy,
      startAt: ago(7),
      endAt: ago(6.9),
      ...(ruleId === undefined ? {} : { ruleId }),
    })
    .returning({ id: reservations.id });
  if (row === undefined) throw new Error('予約を作れなかった');
  return row.id;
}

/** 予約で録ったDRの実体（録画は予約に結ぶ） */
async function addReservedMedia(programId: number, reservationId: number, createdAt = ago(6)) {
  await world.db.insert(programMedia).values(
    await withRecording(world.db, {
      programId,
      kind: 'broadcast',
      status: 'recorded',
      reservationId,
      recordedFrom: ago(7),
      createdAt,
    }),
  );
}

/** 局と正規化名のシリーズ（番組名の判定。時刻ごとに別のシリーズになる）に番組を入れる */
async function intoSeries(programIds: number[], normName: string, slot: number) {
  const [row] = await world.db
    .insert(series)
    .values({
      key: `test:${normName}:${slot}`,
      name: normName,
      channelId: world.channelId,
      basis: 'title_slot',
      normName,
      weekday: 1,
      slotMinute: slot,
    })
    .returning({ id: series.id });
  if (row === undefined) throw new Error('シリーズを作れなかった');
  for (const id of programIds) {
    await world.db.update(programs).set({ seriesId: row.id }).where(eq(programs.id, id));
  }
  return row.id;
}

describe('材料', () => {
  it('残す・予約は自分の印のみ：共通の残す、ほかの人の残す・予約、キーワードの毎回予約は数えない', async () => {
    const me = await ensureTestViewer(world.db);
    const created = await createViewer(world.db, { name: 'そら', color: 'green', pinHash: null });
    if (!created.ok) throw new Error('ユーザーを作れなかった');
    const other = created.viewer;
    const shared = await addProgram({ name: '共通で残した番組', daysAgo: 2, lv1: 5 });
    const othersKeep = await addProgram({ name: 'ほかの人が残した番組', daysAgo: 2, lv1: 5 });
    const mine = await addProgram({ name: '自分が予約した番組', daysAgo: 2, lv1: 5 });
    const othersReserve = await addProgram({ name: 'ほかの人の予約', daysAgo: 2, lv1: 5 });
    const byKeyword = await addProgram({ name: 'キーワードで録った番組', daysAgo: 2, lv1: 5 });
    for (const [programId, userId] of [
      [shared, null],
      [othersKeep, other.id],
    ] as const) {
      await world.db.insert(keeps).values({ programId }).onConflictDoNothing();
      await world.db.insert(keepOwners).values({ programId, userId, createdAt: ago(1) });
    }
    await addReservedMedia(mine, await reserve(mine, me.id));
    await addReservedMedia(othersReserve, await reserve(othersReserve, other.id));
    const [rule] = await world.db
      .insert(reservationRules)
      .values({ kind: 'keyword', keyword: 'きーわーど', createdBy: me.id })
      .returning({ id: reservationRules.id });
    await addReservedMedia(byKeyword, await reserve(byKeyword, me.id, rule?.id));
    const { candidates } = await loadRecommendMaterial(world.db, {
      userId: me.id,
      at: NOW,
      live: true,
    });
    const flags = (id: number) => {
      const c = candidates.find((x) => x.programId === id);
      return { kept: c?.kept, reserved: c?.reserved };
    };
    expect(flags(shared)).toEqual({ kept: false, reserved: false });
    expect(flags(othersKeep)).toEqual({ kept: false, reserved: false });
    expect(flags(mine)).toEqual({ kept: false, reserved: true });
    expect(flags(othersReserve)).toEqual({ kept: false, reserved: false });
    expect(flags(byKeyword)).toEqual({ kept: false, reserved: false });
  });

  it('単位ごとに放送の済んだ回数を数え、開かれなかった日数は同じ局・同じ名前の番組でまとめて数える', async () => {
    const user = await ensureTestViewer(world.db);
    const ep1 = await addProgram({ name: '帯の番組', daysAgo: 3, lv1: 5 });
    const ep2 = await addProgram({ name: '帯の番組', daysAgo: 2, lv1: 5 });
    const moved = await addProgram({ name: '帯の番組', daysAgo: 1, lv1: 5 });
    const single = await addProgram({ name: '特番', daysAgo: 1, lv1: 5 });
    // 毎週の番組：番組表には済んだ回が1つと、来週の回のみ（過去の分は1〜2週間しか残らない）
    const weekly = await addProgram({ name: '週1の番組', daysAgo: 1, lv1: 5 });
    const nextWeek = await addProgram({ name: '週1の番組', daysAgo: -6, lv1: 5 });
    await intoSeries([ep1, ep2], '帯の番組', 600);
    await intoSeries([weekly, nextWeek], '週1の番組', 700);
    // 時刻が離れて別のシリーズになった同じ番組
    await intoSeries([moved], '帯の番組', 1200);
    await intoSeries([single], '特番', 900);
    // 回は毎日替わって出た：3日とも、同じ番組として数える
    for (const [programId, day] of [
      [ep1, '2026-11-17'],
      [ep2, '2026-11-18'],
      [moved, '2026-11-19'],
    ] as const) {
      await world.db
        .insert(recommendationLogs)
        .values({ userId: user.id, programId, day, rank: 1, score: 1, reasonKind: 'other' });
    }
    const { candidates, units } = await loadRecommendMaterial(world.db, {
      userId: user.id,
      at: NOW,
      live: true,
    });
    const c = (id: number) => candidates.find((x) => x.programId === id);
    // 候補の回数は、同じ番組のまとめの番組の数（時刻が離れて別のシリーズになった回も、これからの回も数える）
    expect(c(ep1)?.episodes).toBe(3);
    expect(c(moved)?.episodes).toBe(3);
    expect(c(single)?.episodes).toBe(1);
    expect(c(weekly)?.episodes).toBe(2);
    expect(c(ep1)?.groupKey).toBe(c(moved)?.groupKey);
    expect(units.find((u) => u.key === c(ep1)?.unitKey)?.episodes).toBe(2);
    expect([c(ep1), c(ep2), c(moved)].map((x) => x?.ignoredDays)).toEqual([3, 3, 3]);
    expect(c(single)?.ignoredDays).toBe(0);
  });

  it('recommend showは画面と同じに、「よく視聴するシリーズ」に出るシリーズの回と「おすすめに出さない」を外す', async () => {
    const user = await ensureTestViewer(world.db);
    const seen = await addProgram({ name: '見ているドラマ', daysAgo: 8, lv1: 3 });
    const seen2 = await addProgram({ name: '見ているドラマ', daysAgo: 4, lv1: 3 });
    const next = await addProgram({ name: '見ているドラマ', daysAgo: 1, lv1: 3 });
    await intoSeries([seen, seen2, next], '見ているドラマ', 1260);
    // 違う回を2回視聴したので、「よく視聴するシリーズ」に出て、おすすめには出ない
    await watch(seen, ago(7), 'completed');
    await watch(seen2, ago(3), 'completed');
    const hidden = await addProgram({ name: '出さない番組', daysAgo: 1, lv1: 5 });
    await hideRecommendation(world.db, user.id, hidden);
    await addProgram({ name: 'ふつうの番組', daysAgo: 1, lv1: 5 });
    const text = await run(['recommend', 'show']);
    expect(text).toContain('ふつうの番組');
    expect(text).not.toContain('見ているドラマ');
    expect(text).not.toContain('出さない番組');
    expect(text).toContain('よく視聴するシリーズ 1件');
  });
});

describe('回の選び方と毎日のニュース', () => {
  const material = async () => {
    const user = await ensureTestViewer(world.db);
    return {
      user,
      load: () => loadRecommendMaterial(world.db, { userId: user.id, at: NOW, live: true }),
    };
  };

  it('視聴した回のある番組は続きの回（最後に視聴した回より新しい、視聴していない最も古い回）、視聴していない番組は最も新しい回', async () => {
    const { load } = await material();
    const eps = [];
    for (const daysAgo of [12, 9, 5, 2]) {
      eps.push(await addProgram({ name: '連続ドラマ', daysAgo, lv1: 3 }));
    }
    await intoSeries(eps, '連続ドラマ', 1300);
    // 2回目を見た（1回のみなので「よく視聴するシリーズ」には出ない）
    await watch(eps[1] ?? 0, ago(8), 'completed');
    const fresh = [];
    for (const daysAgo of [6, 3])
      fresh.push(await addProgram({ name: '初めての番組', daysAgo, lv1: 5 }));
    await intoSeries(fresh, '初めての番組', 1400);
    const m = await load();
    const ids = recommend({ ...m, now: NOW }).items.map((i) => i.candidate.programId);
    expect(ids).toContain(eps[2]);
    expect(ids).not.toContain(eps[0]);
    expect(ids).not.toContain(eps[3]);
    expect(ids).toContain(fresh[1]);
    expect(ids).not.toContain(fresh[0]);
  });

  it('毎日のニュースと通販の番組は、個人設定がオンの間は候補から外れ、オフにすると戻る', async () => {
    const { user, load } = await material();
    const news = await addProgram({ name: '夜のニュース', daysAgo: 1, lv1: 0, lv2: 0 });
    const shopping = await addProgram({ name: 'お買い得市場', daysAgo: 1, lv1: 2, lv2: 4 });
    const special = await addProgram({ name: '報道特集', daysAgo: 1, lv1: 0, lv2: 8 });
    const ids = async () => (await load()).candidates.map((c) => c.programId).sort((a, b) => a - b);
    expect((await load()).hideRoutine).toBe(true);
    expect(await ids()).toEqual([special]);
    await world.db.update(users).set({ hideRoutinePrograms: false }).where(eq(users.id, user.id));
    expect(await ids()).toEqual([news, shopping, special].sort((a, b) => a - b));
  });

  it('スキした番組と同じ言葉の番組が上に出て、理由に元の番組と言葉が出る', async () => {
    const { user } = await material();
    const source = await addProgram({ name: '深海探査ミステリー', daysAgo: 20, lv1: 5 });
    await likeProgram(world.db, user.id, source);
    await world.db.update(programLikes).set({ createdAt: ago(5) });
    const same = await addProgram({ name: '深海探査の旅 第3話', daysAgo: 1, lv1: 5 });
    const other = await addProgram({ name: '料理の時間 第3話', daysAgo: 1, lv1: 5 });
    const index: WordIndex = {
      groups: 1000,
      df: new Map([['深海探査', 3]]),
      channels: new Map(),
      showSize: new Map(),
    };
    const m = await loadRecommendMaterial(world.db, {
      userId: user.id,
      at: NOW,
      live: true,
      index,
    });
    expect(m.views.map((v) => [v.programId, v.liked, v.watched])).toEqual([[source, true, false]]);
    const items = recommend({ ...m, now: NOW }).items;
    const hit = items.find((i) => i.candidate.programId === same);
    expect(hit?.reason).toBe('スキした『深海探査ミステリー』と同じ言葉：深海探査');
    expect(hit?.contributions.some((c) => c.kind === 'keyword')).toBe(true);
    expect(
      items
        .find((i) => i.candidate.programId === other)
        ?.contributions.some((c) => c.kind === 'keyword'),
    ).toBe(false);
  });
});

describe('スキの材料', () => {
  it('スキは単位の上限の手応えで、記録の窓の外の番組も単位になる。外した時刻より後の状態には数えない', async () => {
    const user = await ensureTestViewer(world.db);
    const old = await addProgram({ name: '昔の番組', daysAgo: 200, lv1: 5 });
    const recent = await addProgram({ name: '最近の番組', daysAgo: 3, lv1: 5 });
    await likeProgram(world.db, user.id, old);
    await likeProgram(world.db, user.id, recent);
    await world.db.update(programLikes).set({ createdAt: ago(5) });
    await unlikeProgram(world.db, user.id, recent, ago(2));

    const at = (days: number) =>
      loadRecommendMaterial(world.db, { userId: user.id, at: ago(days), live: false });
    const now = await at(0);
    const oldUnit = now.units.find((u) => u.key === `program:${old}`);
    expect(oldUnit?.responses).toEqual([
      { at: ago(0), value: RECOMMEND_PARAMS.unitCap, programId: old, liked: true },
    ]);
    expect(now.units.find((u) => u.key === `program:${recent}`)?.responses).toEqual([]);
    // 外す前の時点では、付いていた
    const before = await at(3);
    expect(before.units.find((u) => u.key === `program:${recent}`)?.responses[0]?.liked).toBe(true);
    // 付ける前の時点では、どちらもない
    const earlier = await at(6);
    expect(earlier.units.find((u) => u.key === `program:${old}`)).toBeUndefined();
  });
});

describe('recommend show', () => {
  it('記録がなければこのMiruneの記録によらない材料のみで並べ、見た番組と通販を外す', async () => {
    const seen = await addProgram({ name: '見た番組', daysAgo: 2, lv1: 3 });
    await watch(seen, ago(1), 'completed');
    await addProgram({ name: '通販の番組', daysAgo: 1, lv1: 2, lv2: 4 });
    await addProgram({ name: '普通の番組', daysAgo: 1, lv1: 5 });
    await addProgram({ name: '[新]新番組', daysAgo: 1, lv1: 5 });
    const text = await run(['recommend', 'show']);
    expect(text).toContain('このMiruneの記録によらない材料のみ');
    expect(text).not.toContain('見た番組');
    expect(text).not.toContain('通販の番組');
    expect(text.indexOf('[新]新番組')).toBeLessThan(text.indexOf('普通の番組'));
    expect(text).toContain('理由：新番組');
  });

  it('「視聴済みにする」だけの番組は好みに数えず、候補から外す。残した番組は上に出る', async () => {
    const marked = await addProgram({ name: '印だけの番組', daysAgo: 3, lv1: 3 });
    await watch(marked, ago(1), 'marked_watched');
    const keptId = await addProgram({ name: '残した番組', daysAgo: 1, lv1: 5 });
    const user = await ensureTestViewer(world.db);
    await world.db.insert(keeps).values({ programId: keptId, createdAt: ago(0.5) });
    // 持ち主は人ごと（keep_owners）。おすすめの材料は自分の持ち主の行を読む
    await world.db
      .insert(keepOwners)
      .values({ programId: keptId, userId: user.id, createdAt: ago(0.5) });
    await addProgram({ name: 'ふつうの番組', daysAgo: 1, lv1: 5 });
    const text = await run(['recommend', 'show', '--explain']);
    expect(text).not.toContain('印だけの番組');
    expect(text.indexOf('残した番組')).toBeLessThan(text.indexOf('ふつうの番組'));
    // 残した番組は手応えの1つに数える（印だけの番組は数えない）
    expect(text).toContain('見たシリーズ 1、');
    expect(text).toContain('所要：');
  });

  it('よく視聴するジャンルの番組が、見ないジャンルより上に出て、理由にジャンルが出る', async () => {
    for (let i = 0; i < 6; i += 1) {
      const id = await addProgram({ name: `見たドラマ${i}`, daysAgo: 10 + i, lv1: 3 });
      await watch(id, ago(9 + i), 'completed');
    }
    for (let i = 0; i < 8; i += 1)
      await addProgram({ name: `流れたバラエティ${i}`, daysAgo: 8, lv1: 5 });
    // 回の印がある（特別番組の加点が付かない）ので、理由はジャンルになる
    await addProgram({ name: '新しいドラマ 第2話', daysAgo: 1, lv1: 3 });
    await addProgram({ name: '新しいバラエティ 第2話', daysAgo: 1, lv1: 5 });
    const text = await run(['recommend', 'show', '--explain']);
    expect(text).toContain('このMiruneの記録で点を付けた');
    expect(text.indexOf('新しいドラマ')).toBeLessThan(text.indexOf('新しいバラエティ'));
    expect(text).toMatch(/理由：よく視聴する.+と同じジャンル/);
  });
});

describe('recommend eval', () => {
  it('再生ごとに、その直前の記録で順を作り、おすすめ以外の入口から初めて見た番組を正解にして、4つの方式を数字で出す', async () => {
    for (let i = 0; i < 6; i += 1) {
      const id = await addProgram({ name: `見たドラマ${i}`, daysAgo: 30 + i, lv1: 3 });
      await watch(id, ago(29 + i), 'completed');
    }
    for (let i = 0; i < 8; i += 1)
      await addProgram({ name: `流れたバラエティ${i}`, daysAgo: 20, lv1: 5 });
    const hit = await addProgram({ name: '見始めるドラマ', daysAgo: 6, lv1: 3 });
    for (let i = 0; i < 4; i += 1)
      await addProgram({ name: `別のバラエティ${i}`, daysAgo: 6, lv1: 5 });
    await watch(hit, ago(3), 'completed');
    // 評価の期間は日本時間の2026-11-16 12:00から。正解は、そのあとの最初の再生
    const text = await run(['recommend', 'eval', '--at', '2026-11-16T12:00', '--days', '7']);
    expect(text).toContain('初めて見たシリーズの再生 1件');
    expect(text).toContain('測れた再生 1');
    for (const label of ["a'（今の方式）", 'でたらめな順', '新しい順', 'a（決めた重みの足し算）']) {
      expect(text).toContain(label);
    }
    // 今の方式は、よく視聴するドラマを上位5本に入れる
    expect(text).toMatch(/a'（今の方式）\s+100\.0%/);
    // 見る前に自分が残す・予約をしていない番組なので、「印なし」に数える
    expect(text).toContain('印あり（見る前に自分が残す・予約をした番組）：0件');
    expect(text).toContain('印なし：1件');
  });

  it('おすすめから開いた再生と、同じ番組の2回目以降の再生は正解にしない。再生ごとに1件数える（日をずらして何度も数えない）', async () => {
    const user = await ensureTestViewer(world.db);
    const first = await addProgram({ name: '最初に見る番組', daysAgo: 8, lv1: 3 });
    const second = await addProgram({ name: '次に見る番組', daysAgo: 8, lv1: 5 });
    const viaRecommend = await addProgram({ name: 'おすすめから見る番組', daysAgo: 8, lv1: 7 });
    // 途中で止めた再生（0.4）のあと、同じ番組を最後まで見る：最初の再生は6日前
    await watch(first, ago(6), 'partial', 'programs', 20 * 60_000);
    await watch(first, ago(3), 'completed');
    await watch(second, ago(2), 'completed');
    await watch(viaRecommend, ago(1), 'completed', 'recommend');
    const from = ago(4);
    const plays = await loadFirstPlays(world.db, user.id, from, NOW);
    // 6日前に初めて見た番組は、期間の前なので数えない。おすすめから開いた再生も数えない
    expect(plays.map((p) => p.programId)).toEqual([second]);
    const text = await run(['recommend', 'eval', '--at', '2026-11-16T12:00', '--days', '7']);
    expect(text).toContain('初めて見たシリーズの再生 1件');
  });

  it('過去の候補は、その時点で上書き済みのDRと、そのあとに作られた予約の録画を含めない', async () => {
    const user = await ensureTestViewer(world.db);
    // DRだけが残っていた番組。5日前に上書きされた（deleted_atは付かず、状態だけがoverwritten）
    const gone = await world.addConverted({
      name: '上書きされた番組',
      recordedFrom: ago(7),
      status: 'queued',
    });
    await world.db
      .update(programMedia)
      .set({ deletedAt: ago(7) })
      .where(eq(programMedia.id, gone.mediaId));
    await world.db.insert(programMedia).values(
      await withRecording(world.db, {
        programId: gone.programId,
        kind: 'broadcast',
        status: 'overwritten',
        mirakcRecorder: 'ch_old',
        mirakcRecordId: 9_001,
        recordedFrom: ago(7),
        createdAt: ago(7),
        updatedAt: ago(5),
      }),
    );
    // 変換版が残っている番組に、2日前（評価の時点のあと）に予約の録画が付いた
    const later = await addProgram({ name: 'あとから予約した番組', daysAgo: 7, lv1: 5 });
    await addReservedMedia(later, await reserve(later, user.id), ago(2));
    const at = (days: number) => ({ userId: user.id, at: ago(days), live: false });
    const before = await loadRecommendMaterial(world.db, at(6));
    const after = await loadRecommendMaterial(world.db, at(4));
    expect(before.candidates.some((c) => c.programId === gone.programId)).toBe(true);
    expect(after.candidates.some((c) => c.programId === gone.programId)).toBe(false);
    expect(after.candidates.find((c) => c.programId === later)?.reserved).toBe(false);
    const nowState = await loadRecommendMaterial(world.db, at(0));
    expect(nowState.candidates.find((c) => c.programId === later)?.reserved).toBe(true);
  });

  it('正解が候補にないときは、測れなかったと出す', async () => {
    await ensureTestViewer(world.db);
    await addProgram({ name: '何も見ていない', daysAgo: 6, lv1: 3 });
    const text = await run(['recommend', 'eval', '--at', '2026-11-16T12:00']);
    expect(text).toContain('測れた再生がない');
  });

  it('--atがないと使い方の間違い', () => {
    expect(() => parseAdminArgs(['recommend', 'eval'])).toThrow('--at');
  });
});

describe('ユーザーの指定', () => {
  it('ユーザーが2人以上なら--viewerが要り、番号か名前で選べる', async () => {
    await ensureTestViewer(world.db);
    await createViewer(world.db, { name: 'そら', color: 'green', pinHash: null });
    await expect(run(['recommend', 'show'])).rejects.toThrow('--viewer');
    await expect(run(['recommend', 'show', '--viewer', 'いない人'])).rejects.toThrow(
      '見つからない',
    );
    expect(await run(['recommend', 'show', '--viewer', 'そら'])).toContain('見たシリーズ');
  });
});
