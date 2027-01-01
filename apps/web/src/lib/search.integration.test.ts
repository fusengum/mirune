import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  backfillSeries,
  channels,
  createDb,
  keepOwners,
  keeps,
  programMedia,
  programs,
  runMigrations,
  series,
  seriesRules,
  users,
} from '@mirune/shared/db';
import { defaultProgramFilter, parseProgramFilter } from './program-filter';
import { conditionNames, listProgramPage, programFacets } from './programs';
import {
  listSearchChannels,
  parseSearchFilter,
  searchHref,
  searchPrograms,
  searchRank,
} from './search';
import {
  disableAlwaysKeepOfProgram,
  enableAlwaysKeep,
  getProgramSeriesCard,
  listAlwaysKeepSeries,
} from './series';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';

/*
 * 本物のPostgres（testcontainers）で、検索・録画一覧の絞り込みと並べ替え・分類の件数・毎回残すを確かめる。
 * 1年分の番組での性能はsearch-perf.integration.test.ts。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;

const jst = (text: string): Date => new Date(`${text}:00+09:00`);

let channelA = 0;
let channelB = 0;
let alice = 0;
let bob = 0;
const id: Record<string, number> = {};
let seq = 0;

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

interface ProgramSpec {
  key: string;
  channel: number;
  name: string;
  start: string;
  minutes?: number;
  description?: string | null;
  extended?: { heading: string; body: string }[] | null;
  genres?: { lv1: number; lv2: number }[];
}

async function addProgram(spec: ProgramSpec): Promise<number> {
  seq += 1;
  const programId = 700_000_000_000 + seq;
  const startAt = jst(spec.start);
  const minutes = spec.minutes ?? 60;
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: spec.channel,
      eventId: seq,
      startAt,
      endAt: new Date(startAt.getTime() + minutes * 60_000),
      durationMs: minutes * 60_000,
      name: spec.name,
      description: spec.description ?? null,
      extended: spec.extended ?? null,
      genres: spec.genres ?? [],
    });
  id[spec.key] = programId;
  return programId;
}

async function addMedia(
  programId: number,
  kind: 'converted' | 'broadcast',
  status: (typeof programMedia.$inferInsert)['status'],
  over: Partial<Parameters<typeof withRecording>[1]> = {},
): Promise<void> {
  seq += 1;
  await db.insert(programMedia).values(
    await withRecording(db, {
      programId,
      kind,
      status,
      quality: kind === 'converted' ? 'standard' : null,
      path: kind === 'converted' && status === 'ready' ? `/srv/archive/${seq}.ts` : null,
      durationMs: 3_500_000,
      mirakcRecorder: 'ch_x',
      mirakcRecordId: seq,
      // 録画一覧に並ぶのは予約で録った番組と残した番組。既定は予約の録画にして並べる（全録の番組は個別に指定する）
      origin: 'reservation',
      recordedFrom: new Date(1_700_000_000_000 + seq * 1000),
      ...over,
    }),
  );
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 6 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);

  channelA = await addChannel(1040, 'テレビA', 1);
  channelB = await addChannel(1056, 'テレビB', 2);
  const [a, b] = await db
    .insert(users)
    .values([
      { login: 'alice@example.com', displayName: 'Alice' },
      { login: 'bob@example.com', displayName: 'Bob' },
    ])
    .returning({ id: users.id });
  alice = a?.id ?? 0;
  bob = b?.id ?? 0;

  // 11/5 21:00町中華（変換済み。説明・詳しい内容にラーメン）
  await addProgram({
    key: 'chuka',
    channel: channelA,
    name: '町中華めぐり[字]',
    start: '2026-11-05 21:00',
    description: '下町の老舗を訪ね、名物のラーメンと餃子を味わう。',
    extended: [{ heading: '出演者', body: '山田太郎、鈴木花子' }],
    genres: [{ lv1: 5, lv2: 5 }],
  });
  await addMedia(id.chuka ?? 0, 'converted', 'ready', { expiresAt: jst('2026-11-19 21:00') });

  // 11/4 18:00ニュース（DRのみ。説明は全角の「ＮＨＫ」）
  await addProgram({
    key: 'news',
    channel: channelB,
    name: '夕方ニュース',
    start: '2026-11-04 18:00',
    description: 'ＮＨＫ からのお知らせ',
    genres: [{ lv1: 0, lv2: 0 }],
  });
  await addMedia(id.news ?? 0, 'broadcast', 'available', {
    estimatedOverwriteAt: jst('2026-11-06 18:00'),
  });

  // 11/3 19:00路線の旅（変換済み。残している。ジャンルが2つ）
  await addProgram({
    key: 'trip',
    channel: channelA,
    name: 'ローカル路線の旅',
    start: '2026-11-03 19:00',
    description: 'ご当地ラーメンを食べ歩く旅。',
    genres: [
      { lv1: 5, lv2: 5 },
      { lv1: 10, lv2: 0 },
    ],
  });
  await addMedia(id.trip ?? 0, 'converted', 'ready', { expiresAt: jst('2026-11-17 19:00') });
  // 残した番組。持ち主は共通（NULL）にして、人を選ばない問い合わせにも出す
  await db.insert(keeps).values({ programId: id.trip ?? 0 });
  await db.insert(keepOwners).values({ programId: id.trip ?? 0, userId: null });

  // 11/6 1:00深夜アニメ（変換待ちだけ。再生できない）
  await addProgram({
    key: 'anime',
    channel: channelA,
    name: '深夜アニメA 第6話',
    start: '2026-11-06 01:00',
    minutes: 30,
    description: 'ラーメンを食べる回。',
    genres: [{ lv1: 7, lv2: 0 }],
  });
  await addMedia(id.anime ?? 0, 'converted', 'queued');

  // 11/2 18:00情報番組（録画なし。詳しい内容にラーメン）
  await addProgram({
    key: 'info',
    channel: channelB,
    name: '情報番組',
    start: '2026-11-02 18:00',
    extended: [{ heading: '特集', body: '冬のラーメン新店ガイド' }],
    genres: [{ lv1: 2, lv2: 0 }],
  });

  // LIKEの特殊文字を含む番組
  await addProgram({
    key: 'percent',
    channel: channelB,
    name: '100%ジュース',
    start: '2026-11-01 12:00',
    description: 'under_score の話',
  });
  await addProgram({
    key: 'plain',
    channel: channelB,
    name: '1000ジュース',
    start: '2026-11-01 13:00',
    description: 'underXscore の話',
  });

  // 毎週木曜21:00の連続ドラマ3回（番組名の判定で同じシリーズになる）
  for (const [key, start, expires] of [
    ['drama5', '2026-10-22 21:00', '2026-11-09 21:00'],
    ['drama6', '2026-10-29 21:00', '2026-11-12 21:00'],
    ['drama7', '2026-11-05 21:30', '2026-11-19 21:30'],
  ] as const) {
    await addProgram({
      key,
      channel: channelB,
      name: `連続ドラマ 第${key.slice(-1)}話`,
      start,
      genres: [{ lv1: 3, lv2: 0 }],
    });
    await addMedia(id[key] ?? 0, 'converted', 'ready', { expiresAt: jst(expires) });
  }

  // 10/20 12:00 全録だけの番組（予約も残しもしていない。録画一覧には並べず、検索と番組表で見る）
  await addProgram({
    key: 'zenroku',
    channel: channelB,
    name: '全録だけの番組',
    start: '2026-10-20 12:00',
  });
  await addMedia(id.zenroku ?? 0, 'converted', 'ready', {
    origin: 'timeshift',
    expiresAt: jst('2026-11-03 12:00'),
  });

  await backfillSeries(db);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

const names = (page: { items: { name: string }[] }): string[] => page.items.map((i) => i.name);

describe('シリーズの判定の保存', () => {
  it('番組名と曜日・時刻で、連続ドラマの3回が同じシリーズになる', async () => {
    const rows = await db
      .select({ id: programs.id, seriesId: programs.seriesId, basis: programs.seriesBasis })
      .from(programs);
    const of = (key: string) => rows.find((r) => r.id === id[key]);
    const drama = [of('drama5'), of('drama6'), of('drama7')];
    expect(new Set(drama.map((r) => r?.seriesId)).size).toBe(1);
    expect(drama[0]?.seriesId).not.toBeNull();
    expect(drama.every((r) => r?.basis === 'title_slot')).toBe(true);
    // 町中華は別のシリーズ
    expect(of('chuka')?.seriesId).not.toBe(drama[0]?.seriesId);
    const [row] = await db
      .select()
      .from(series)
      .where(eq(series.id, drama[0]?.seriesId ?? 0));
    expect(row).toMatchObject({
      name: '連続ドラマ',
      basis: 'title_slot',
      normName: '連続ドラマ',
      weekday: 4,
    });
  });

  it('判定していない番組は0になり、もう一度かけても何も起きない', async () => {
    expect(await backfillSeries(db)).toBe(0);
  });
});

describe('録画一覧：再生できる番組', () => {
  it('変換済み、またはDRが残っている番組だけを出す（変換待ちだけ・録画なしは出さない）', async () => {
    const page = await listProgramPage(db, defaultProgramFilter());
    expect(names(page)).toEqual([
      '連続ドラマ 第7話',
      '町中華めぐり[字]',
      '夕方ニュース',
      'ローカル路線の旅',
      '連続ドラマ 第6話',
      '連続ドラマ 第5話',
    ]);
    expect(page.total).toBe(6);
  });

  it('全録だけの番組は並べない。残せば並び、検索には元から出る（録画一覧の範囲）', async () => {
    const zenroku = id.zenroku ?? 0;
    const inList = async (): Promise<boolean> =>
      (await listProgramPage(db, defaultProgramFilter())).items.some((i) => i.id === zenroku);
    const inFacets = async (): Promise<number> =>
      (await programFacets(db, defaultProgramFilter({ axis: 'channel' }))).items.find(
        (i) => i.key === String(channelB),
      )?.count ?? 0;
    const found = async (): Promise<boolean> =>
      (await searchPrograms(db, parseSearchFilter({ q: '全録だけ', playable: '0' }))).items.some(
        (i) => i.id === zenroku,
      );

    expect(await inList()).toBe(false);
    expect(await inFacets()).toBe(4);
    expect(await found()).toBe(true);

    await db.insert(keeps).values({ programId: zenroku });
    await db.insert(keepOwners).values({ programId: zenroku, userId: null });
    try {
      expect(await inList()).toBe(true);
      expect(await inFacets()).toBe(5);
    } finally {
      await db.delete(keeps).where(eq(keeps.programId, zenroku));
    }
    expect(await inList()).toBe(false);
  });

  it('DRのみの番組は、変換済みの映像がなくDRを持つ', async () => {
    const page = await listProgramPage(db, defaultProgramFilter());
    const news = page.items.find((i) => i.name === '夕方ニュース');
    expect(news?.media).toEqual([]);
    expect(news?.broadcast).toHaveLength(1);
  });
});

describe('録画一覧：絞り込み', () => {
  it('ジャンルの大分類で絞る（番組が複数のジャンルを持てば、どれでも当たる）', async () => {
    expect(
      names(await listProgramPage(db, defaultProgramFilter({ genre: { lv1: 5, lv2: null } }))),
    ).toEqual(['町中華めぐり[字]', 'ローカル路線の旅']);
    expect(
      names(await listProgramPage(db, defaultProgramFilter({ genre: { lv1: 10, lv2: null } }))),
    ).toEqual(['ローカル路線の旅']);
  });

  it('ジャンルの中分類で絞る', async () => {
    expect(
      names(await listProgramPage(db, defaultProgramFilter({ genre: { lv1: 5, lv2: 5 } }))),
    ).toEqual(['町中華めぐり[字]', 'ローカル路線の旅']);
    expect(
      names(await listProgramPage(db, defaultProgramFilter({ genre: { lv1: 5, lv2: 0 } }))),
    ).toEqual([]);
  });

  it('局で絞る', async () => {
    const page = await listProgramPage(db, defaultProgramFilter({ channelId: channelB }));
    expect(names(page)).toEqual([
      '連続ドラマ 第7話',
      '夕方ニュース',
      '連続ドラマ 第6話',
      '連続ドラマ 第5話',
    ]);
  });

  it('シリーズで絞る', async () => {
    const [row] = await db
      .select({ seriesId: programs.seriesId })
      .from(programs)
      .where(eq(programs.id, id.drama5 ?? 0));
    const page = await listProgramPage(db, defaultProgramFilter({ seriesId: row?.seriesId ?? 0 }));
    expect(names(page)).toEqual(['連続ドラマ 第7話', '連続ドラマ 第6話', '連続ドラマ 第5話']);
  });

  it('日付（日本時間の暦の日）の範囲で絞る。両端の日を含む', async () => {
    const day = await listProgramPage(
      db,
      defaultProgramFilter({ from: '2026-11-05', to: '2026-11-05' }),
    );
    expect(names(day)).toEqual(['連続ドラマ 第7話', '町中華めぐり[字]']);
    const range = await listProgramPage(
      db,
      defaultProgramFilter({ from: '2026-11-03', to: '2026-11-04' }),
    );
    expect(names(range)).toEqual(['夕方ニュース', 'ローカル路線の旅']);
    // 片方だけ
    expect(names(await listProgramPage(db, defaultProgramFilter({ from: '2026-11-05' })))).toEqual([
      '連続ドラマ 第7話',
      '町中華めぐり[字]',
    ]);
    expect(names(await listProgramPage(db, defaultProgramFilter({ to: '2026-10-29' })))).toEqual([
      '連続ドラマ 第6話',
      '連続ドラマ 第5話',
    ]);
  });

  it('条件を重ねると、すべてに当てはまる番組のみ', async () => {
    const page = await listProgramPage(
      db,
      defaultProgramFilter({ channelId: channelA, genre: { lv1: 5, lv2: null }, to: '2026-11-04' }),
    );
    expect(names(page)).toEqual(['ローカル路線の旅']);
  });

  it('URLから読んだ条件で同じ結果になる', async () => {
    const filter = parseProgramFilter({ channel: String(channelA), genre: '5', sort: 'old' });
    expect(names(await listProgramPage(db, filter))).toEqual([
      'ローカル路線の旅',
      '町中華めぐり[字]',
    ]);
  });
});

describe('録画一覧：並べ替え', () => {
  it('新しい順・古い順', async () => {
    const newest = names(await listProgramPage(db, defaultProgramFilter({ sort: 'new' })));
    const oldest = names(await listProgramPage(db, defaultProgramFilter({ sort: 'old' })));
    expect(oldest).toEqual([...newest].reverse());
    expect(oldest[0]).toBe('連続ドラマ 第5話');
  });

  it('消える日が近い順：DRの上書きが近いものが先、残している番組は最後', async () => {
    const page = await listProgramPage(db, defaultProgramFilter({ sort: 'expiry' }));
    expect(names(page)).toEqual([
      // DRの上書きの見込み11/6
      '夕方ニュース',
      // 変換済みの保持期間の終わり11/9、11/12、11/19（同じ日は新しい番組が先）
      '連続ドラマ 第5話',
      '連続ドラマ 第6話',
      '町中華めぐり[字]',
      '連続ドラマ 第7話',
      // 残している番組は消えないので最後
      'ローカル路線の旅',
    ]);
  });

  it('同じ値の番組があっても、ページの境目で順がぶれない', async () => {
    const first = await listProgramPage(db, defaultProgramFilter({ sort: 'expiry' }));
    const again = await listProgramPage(db, defaultProgramFilter({ sort: 'expiry' }));
    expect(first.items.map((i) => i.id)).toEqual(again.items.map((i) => i.id));
  });
});

describe('録画一覧：分類（左の一覧）の件数', () => {
  it('ジャンル：大分類の件数。「すべて」は分類を外した件数', async () => {
    const facets = await programFacets(db, defaultProgramFilter({ axis: 'genre' }));
    expect(facets.total).toBe(6);
    expect(facets.items).toEqual([
      { key: '0', label: 'ニュース・報道', count: 1 },
      { key: '3', label: 'ドラマ', count: 3 },
      { key: '5', label: 'バラエティ', count: 2 },
      { key: '10', label: '趣味・教育', count: 1 },
    ]);
    expect(facets.minors).toEqual([]);
  });

  it('ジャンル：大分類を選ぶと中分類の件数が出る。選んだジャンルの隣の件数も変わらない', async () => {
    const facets = await programFacets(
      db,
      defaultProgramFilter({ axis: 'genre', genre: { lv1: 5, lv2: null } }),
    );
    expect(facets.items.find((i) => i.key === '5')?.count).toBe(2);
    expect(facets.items.find((i) => i.key === '3')?.count).toBe(3);
    expect(facets.minors).toEqual([{ key: '5.5', label: '旅バラエティ', count: 2 }]);
  });

  it('分類の件数は、ほかの絞り込みを効かせたまま数える', async () => {
    const facets = await programFacets(
      db,
      defaultProgramFilter({ axis: 'channel', genre: { lv1: 5, lv2: null }, from: '2026-11-05' }),
    );
    expect(facets.total).toBe(1);
    expect(facets.items).toEqual([{ key: String(channelA), label: 'テレビA', count: 1 }]);
  });

  it('チャンネル：番組のある局を、局の並びで', async () => {
    const facets = await programFacets(db, defaultProgramFilter({ axis: 'channel' }));
    expect(facets.items).toEqual([
      { key: String(channelA), label: 'テレビA', count: 2 },
      { key: String(channelB), label: 'テレビB', count: 4 },
    ]);
  });

  it('シリーズ：2本以上あるものを多い順に。選んでいれば1本でも入る', async () => {
    const facets = await programFacets(db, defaultProgramFilter({ axis: 'series' }));
    expect(facets.items).toHaveLength(1);
    expect(facets.items[0]).toMatchObject({ label: '連続ドラマ', count: 3 });

    const [chuka] = await db
      .select({ seriesId: programs.seriesId })
      .from(programs)
      .where(eq(programs.id, id.chuka ?? 0));
    const selected = await programFacets(
      db,
      defaultProgramFilter({ axis: 'series', seriesId: chuka?.seriesId ?? 0 }),
    );
    expect(selected.items.map((i) => i.label)).toContain('町中華めぐり');
  });

  it('日付：日ごとの件数（新しい日が先、日本時間の暦の日）', async () => {
    const facets = await programFacets(db, defaultProgramFilter({ axis: 'date' }));
    expect(facets.items).toEqual([
      { key: '2026-11-05', label: '2026-11-05', count: 2 },
      { key: '2026-11-04', label: '2026-11-04', count: 1 },
      { key: '2026-11-03', label: '2026-11-03', count: 1 },
      { key: '2026-10-29', label: '2026-10-29', count: 1 },
      { key: '2026-10-22', label: '2026-10-22', count: 1 },
    ]);
  });

  it('選んでいる条件の名前', async () => {
    const [row] = await db
      .select({ seriesId: programs.seriesId })
      .from(programs)
      .where(eq(programs.id, id.drama5 ?? 0));
    expect(
      await conditionNames(
        db,
        defaultProgramFilter({
          channelId: channelA,
          seriesId: row?.seriesId ?? 0,
          genre: { lv1: 7, lv2: null },
        }),
      ),
    ).toEqual({ channelName: 'テレビA', seriesName: '連続ドラマ', genreName: 'アニメ・特撮' });
  });
});

/** 検索の並び（searchOrder）：再生できる番組を新しい順、放送予定を近い順、残りを新しい順 */
function expectSearchOrder(
  items: Awaited<ReturnType<typeof searchPrograms>>['items'],
  sort: 'new' | 'old' = 'new',
): void {
  const now = new Date();
  const ranks = items.map((item) => searchRank(item, now));
  expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  for (const rank of [0, 1, 2]) {
    const times = items
      .filter((item) => searchRank(item, now) === rank)
      .map((item) => item.startAt.getTime());
    const ascending = rank === 1 || sort === 'old';
    expect(times).toEqual([...times].sort((a, b) => (ascending ? a - b : b - a)));
  }
}

describe('検索', () => {
  // 「再生できるもののみ」の既定（選択）を外して、録画していない番組も含めて確かめる（選択するときはplayable: '1'）
  const search = (query: Record<string, string>) =>
    searchPrograms(db, parseSearchFilter({ playable: '0', ...query }));

  it('語も条件もなければ何も探さない（再生できるもののみだけでも探さない）', async () => {
    expect((await search({ q: '  ' })).total).toBe(0);
    expect((await search({})).total).toBe(0);
    expect((await search({ playable: '1' })).total).toBe(0);
  });

  it('語が空でも、局・ジャンル・日付のどれかを選んでいれば、その条件で全件から出す（再生できる番組が先）', async () => {
    const byChannel = await search({ channel: String(channelB) });
    expect(byChannel.total).toBeGreaterThan(0);
    expect(byChannel.items.every((item) => item.channelId === channelB)).toBe(true);

    const byGenre = await search({ genre: '5' });
    expect(byGenre.total).toBeGreaterThan(0);
    expect(byGenre.items.every((item) => JSON.stringify(item.genres).includes('"lv1":5'))).toBe(
      true,
    );

    const byDate = await search({ q: '', from: '2026-11-05' });
    expect(byDate.total).toBeGreaterThan(0);
    for (const page of [byChannel, byGenre, byDate]) expectSearchOrder(page.items);
    // 語を足した検索の結果は、条件だけの結果に含まれる
    const withTerm = await search({ q: 'ラーメン', from: '2026-11-05' });
    expect(byDate.total).toBeGreaterThanOrEqual(withTerm.total);
  });

  it('古い順は、再生できる番組を放送の古い順に並べる', async () => {
    const page = await search({ from: '2026-11-01', playable: '1', sort: 'old' });
    expect(page.total).toBeGreaterThan(1);
    expectSearchOrder(page.items, 'old');
    const newest = await search({ from: '2026-11-01', playable: '1' });
    expect(page.items.map((i) => i.id)).toEqual([...newest.items].reverse().map((i) => i.id));
  });

  it('「再生できるもののみ」を外して古い順でも、放送予定は近い順で再生できる番組のあと', async () => {
    const page = await search({ from: '2026-11-01', sort: 'old' });
    expect(page.items.some((item) => searchRank(item, new Date()) !== 0)).toBe(true);
    expectSearchOrder(page.items, 'old');
  });

  it('条件だけのURLは、作り直しても同じ結果になる（戻る・共有）', async () => {
    const filter = parseSearchFilter({ genre: '5', from: '2026-11-01', playable: '1' });
    const href = searchHref(filter);
    expect(href).not.toContain('q=');
    const reparsed = parseSearchFilter(Object.fromEntries(new URL(href, 'http://x').searchParams));
    const a = await searchPrograms(db, filter);
    const b = await searchPrograms(db, reparsed);
    expect(b.items.map((i) => i.id)).toEqual(a.items.map((i) => i.id));
    expect(b.total).toBe(a.total);
  });

  it('イベント共有の番組（サブチャンネルに本チャンネルから写したもの）は出さない', async () => {
    const before = await search({ q: '町中華' });
    const shared = await addProgram({
      key: 'chukaShared',
      channel: channelB,
      name: '町中華めぐり[字]',
      start: '2026-11-05 21:00',
      description: '下町の老舗を訪ね、名物のラーメンと餃子を味わう。',
    });
    await db
      .update(programs)
      .set({ sharedWithProgramId: id.chuka ?? 0 })
      .where(eq(programs.id, shared));
    try {
      const after = await search({ q: '町中華' });
      expect(after.items.map((i) => i.id)).toEqual(before.items.map((i) => i.id));
      expect(after.items.map((i) => i.id)).not.toContain(shared);
    } finally {
      await db.delete(programs).where(eq(programs.id, shared));
    }
  });

  it('番組名・説明・詳しい内容のどれかに当たる番組を、再生できる番組を先に、放送が新しい順に出す。録っていない番組も出す', async () => {
    const page = await search({ q: 'ラーメン' });
    // 再生できる番組が先（新しい順）、そのあとに再生できない番組（新しい順）
    expect(names(page)).toEqual([
      '町中華めぐり[字]', // 説明と詳しい内容
      'ローカル路線の旅', // 説明
      '深夜アニメA 第6話', // 説明（変換待ちだけ）
      '情報番組', // 詳しい内容（録画なし）
    ]);
    expect(page.total).toBe(4);
  });

  it('番組名に当たる', async () => {
    expect(names(await search({ q: '町中華' }))).toEqual(['町中華めぐり[字]']);
  });

  it('詳しい内容（出演者など）に当たる', async () => {
    expect(names(await search({ q: '鈴木花子' }))).toEqual(['町中華めぐり[字]']);
    // 見出しも検索の対象
    expect(names(await search({ q: '出演者' }))).toEqual(['町中華めぐり[字]']);
  });

  it('全角と半角・大文字と小文字の違いを越えて当たる', async () => {
    expect(names(await search({ q: 'NHK' }))).toEqual(['夕方ニュース']);
    expect(names(await search({ q: 'ｎｈｋ' }))).toEqual(['夕方ニュース']);
    // 半角カナ
    expect(names(await search({ q: 'ﾗｰﾒﾝ' }))).toHaveLength(4);
  });

  it('空白で区切った語は、すべてを含む番組のみ（AND）。語は項目をまたいでもよい', async () => {
    expect(names(await search({ q: 'ラーメン 餃子' }))).toEqual(['町中華めぐり[字]']);
    expect(names(await search({ q: 'ラーメン　鈴木' }))).toEqual(['町中華めぐり[字]']);
    expect(names(await search({ q: 'ラーメン 存在しない語' }))).toEqual([]);
  });

  it('LIKEの特殊文字は文字として探す', async () => {
    expect(names(await search({ q: '100%' }))).toEqual(['100%ジュース']);
    expect(names(await search({ q: 'under_score' }))).toEqual(['100%ジュース']);
    expect(names(await search({ q: '%' }))).toEqual(['100%ジュース']);
  });

  it('SQLの記号を入れても壊れない', async () => {
    expect((await search({ q: "'; drop table programs; --" })).total).toBe(0);
    expect((await listProgramPage(db, defaultProgramFilter())).total).toBe(6);
  });

  it('再生できるもののみで絞る', async () => {
    const page = await search({ q: 'ラーメン', playable: '1' });
    expect(names(page)).toEqual(['町中華めぐり[字]', 'ローカル路線の旅']);
    // DRのみの番組も再生できる
    expect(names(await search({ q: 'NHK', playable: '1' }))).toEqual(['夕方ニュース']);
  });

  it('局・ジャンル・日付で絞る', async () => {
    expect(names(await search({ q: 'ラーメン', channel: String(channelB) }))).toEqual(['情報番組']);
    expect(names(await search({ q: 'ラーメン', genre: '5' }))).toEqual([
      '町中華めぐり[字]',
      'ローカル路線の旅',
    ]);
    expect(names(await search({ q: 'ラーメン', genre: '7.0' }))).toEqual(['深夜アニメA 第6話']);
    expect(names(await search({ q: 'ラーメン', from: '2026-11-05' }))).toEqual([
      '町中華めぐり[字]',
      '深夜アニメA 第6話',
    ]);
    expect(names(await search({ q: 'ラーメン', to: '2026-11-03' }))).toEqual([
      'ローカル路線の旅',
      '情報番組',
    ]);
  });

  it('ページ送り：範囲を超えたページは最後のページ', async () => {
    const page = await search({ q: 'ラーメン', page: '99' });
    expect(page.page).toBe(1);
    expect(page.pageCount).toBe(1);
  });

  it('結果に状態（実体）と局名と、サムネイルの有無を持つ', async () => {
    const page = await search({ q: '夕方' });
    const item = page.items[0];
    expect(item?.channelName).toBe('テレビB');
    expect(item?.media.map((m) => `${m.kind}:${m.status}`)).toEqual(['broadcast:available']);
    expect(item?.thumbnailMediaId).toBeNull();
  });

  it('局の選択肢は番組表と同じ並び', async () => {
    expect((await listSearchChannels(db)).map((c) => c.name)).toEqual(['テレビA', 'テレビB']);
  });

  it('検索のURLは、検索語と条件を持ち、詳細を開いた形も作れる', () => {
    const filter = parseSearchFilter({
      q: 'ラーメン 餃子',
      channel: '3',
      playable: '1',
      page: '2',
    });
    expect(searchHref(filter)).toBe(
      '/search?q=%E3%83%A9%E3%83%BC%E3%83%A1%E3%83%B3+%E9%A4%83%E5%AD%90&channel=3',
    );
    expect(searchHref(filter, { page: 3 }, 77)).toContain('&page=3&program=77');
  });
});

describe('毎回残す（人ごと）', () => {
  it('番組から付けると、そのシリーズに付く。付いていれば何も変えない', async () => {
    const first = await enableAlwaysKeep(db, id.drama6 ?? 0, alice);
    expect(first).toMatchObject({ status: 'on', name: '連続ドラマ' });
    const again = await enableAlwaysKeep(db, id.drama7 ?? 0, alice);
    expect(again).toMatchObject({ status: 'on' });
    expect((await db.select().from(seriesRules).where(eq(seriesRules.userId, alice))).length).toBe(
      1,
    );
  });

  it('カードの状態は人ごと', async () => {
    const mine = await getProgramSeriesCard(db, id.drama5 ?? 0, alice);
    const theirs = await getProgramSeriesCard(db, id.drama5 ?? 0, bob);
    expect(mine).toMatchObject({
      name: '連続ドラマ',
      alwaysKeep: true,
      playableCount: 3,
      basisText: '番組名と放送時刻から判定',
      slotText: '木曜21:00ごろ',
    });
    expect(theirs?.alwaysKeep).toBe(false);
  });

  it('録画一覧の行に、自分が付けているシリーズの印が付く', async () => {
    const mine = await listProgramPage(db, defaultProgramFilter(), alice);
    expect(mine.items.filter((i) => i.alwaysKeep).map((i) => i.name)).toEqual([
      '連続ドラマ 第7話',
      '連続ドラマ 第6話',
      '連続ドラマ 第5話',
    ]);
    const theirs = await listProgramPage(db, defaultProgramFilter(), bob);
    expect(theirs.items.some((i) => i.alwaysKeep)).toBe(false);
  });

  it('付けているシリーズの一覧（自分の分のみ）', async () => {
    const entries = await listAlwaysKeepSeries(db, alice);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      name: '連続ドラマ',
      channelName: 'テレビB',
      playableCount: 3,
      keptCount: 0,
      slotText: '木曜21:00ごろ',
    });
    expect(await listAlwaysKeepSeries(db, bob)).toEqual([]);
  });

  it('まだ判定していない番組でも、付けるときに判定する', async () => {
    await db
      .update(programs)
      .set({ seriesId: null, seriesBasis: null })
      .where(eq(programs.id, id.chuka ?? 0));
    const result = await enableAlwaysKeep(db, id.chuka ?? 0, bob);
    expect(result).toMatchObject({ status: 'on', name: '町中華めぐり' });
    const [row] = await db
      .select()
      .from(programs)
      .where(eq(programs.id, id.chuka ?? 0));
    expect(row?.seriesBasis).toBe('title_slot');
  });

  it('番組名がなく、シリーズを持たない番組には付けられない。番組がなければnot_found', async () => {
    await addProgram({
      key: 'unnamed',
      channel: channelA,
      name: '(番組名なし)',
      start: '2026-11-07 10:00',
    });
    expect(await enableAlwaysKeep(db, id.unnamed ?? 0, alice)).toEqual({ status: 'no_series' });
    expect(await enableAlwaysKeep(db, 999_999_999, alice)).toEqual({ status: 'not_found' });
  });

  it('外すと一覧から消える。付いていなくても成功し、ほかの人の設定は変わらない', async () => {
    expect(await disableAlwaysKeepOfProgram(db, id.drama5 ?? 0, alice)).toMatchObject({
      status: 'off',
    });
    expect(await disableAlwaysKeepOfProgram(db, id.drama5 ?? 0, alice)).toMatchObject({
      status: 'off',
    });
    expect(await listAlwaysKeepSeries(db, alice)).toEqual([]);
    expect((await listAlwaysKeepSeries(db, bob)).map((e) => e.name)).toEqual(['町中華めぐり']);
  });
});
