import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  backfillSeries,
  channels,
  createDb,
  runMigrations,
  users,
} from '@mirune/shared/db';
import { defaultProgramFilter } from './program-filter';
import { loadProgramScenes } from './caption-search';
import { listProgramPage, programFacets } from './programs';
import { parseSearchFilter, searchPrograms, searchRank } from './search';
import { type TestService, startTestPostgres } from '@mirune/shared/testing';

/*
 * 1年分の番組（8局 × 365日 × 1日40番組 = 約11.7万本）で、検索と録画一覧の問い合わせが索引を使うかを
 * EXPLAINで確かめる。録画は直近14日分（変換済み）と直近2日分（DR）。
 * 字幕は、直近の録画すべて（4,800録画）に1録画480行、合わせて約230万行（8局 × 24時間 × 14日の見込み215万行より少し多い。
 * docs/design/caption-search.md §1）。録画の半分には、CM解析（12区間）がある。
 * 音声の文字起こしの行（source = 'audio'）は、同じ録画すべてに1録画480行（字幕と同じ数。設計は「全体で字幕の表の2倍前後」。
 * docs/design/transcript-search.md §7.4）。合わせて約460万行で、音声の行が増えても索引の効き方が落ちないことを確かめる。
 * テロップの行（source = 'telop'）も同じ録画すべてに1録画480行（約230万行。多めの見込み）、合わせて約690万行。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let userId = 0;
let backfillMs = 0;
/** 発行されたSQLと引数（EXPLAINにかける） */
const issued: { query: string; params: unknown[] }[] = [];

const DAYS = 365;
const PER_DAY = 40;
const CHANNELS = 8;
const CAPTION_LINES_PER_RECORDING = 480;
const AUDIO_LINES_PER_RECORDING = 480;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, {
    max: 4,
    logger: {
      logQuery: (query, params) => {
        issued.push({ query, params });
      },
    },
  });
  db = handle.db;
  await runMigrations(db, migrationsFolder);

  for (let i = 0; i < CHANNELS; i += 1) {
    await db.insert(channels).values({
      networkId: 32736,
      serviceId: 1000 + i,
      mirakcServiceId: 32736 * 100000 + 1000 + i,
      name: `局${i + 1}`,
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      sortOrder: i,
    });
  }
  const [user] = await db
    .insert(users)
    .values({ login: 'perf@example.com', displayName: 'Perf' })
    .returning({ id: users.id });
  userId = user?.id ?? 0;

  // 番組：局ごとに1日40本（36分刻み）。名前は300種類を回し、説明と詳しい内容は番組ごとに違う文。
  // 「ラーメン」は500本に1本、「希少語」は20,000本に1本、「野球」は50本に1本
  await db.execute(sql`
    with ch as (select id, row_number() over (order by id) - 1 as k from channels),
    g as (
      select ch.id as channel_id,
             (ch.k * ${DAYS * PER_DAY} + d.i * ${PER_DAY} + s.i)::bigint as n,
             (timestamptz '2026-11-08 00:00:00+09' - (d.i || ' days')::interval
               + (s.i * 36 || ' minutes')::interval) as start_at
      from ch
      cross join generate_series(0, ${DAYS - 1}) as d(i)
      cross join generate_series(0, ${PER_DAY - 1}) as s(i)
    )
    insert into programs (id, mirakc_program_id, channel_id, event_id, start_at, end_at, duration_ms, name, description, extended, genres)
    overriding system value
    select
      700000000000 + n,
      700000000000 + n,
      channel_id,
      (n % 65536)::int,
      start_at,
      start_at + interval '36 minutes',
      36 * 60000,
      '番組' || (n % 300) || ' 第' || (n % 97) || '話',
      '説明文' || n || 'です。'
        || case when n % 500 = 0 then 'ラーメンの特集。' else '' end
        || case when n % 20000 = 0 then '希少語を含む。' else '' end
        || case when n % 50 = 0 then '野球中継。' else '' end,
      jsonb_build_array(jsonb_build_object('heading', '出演者', 'body', '出演者' || (n % 50) || '、タレント' || (n % 31))),
      jsonb_build_array(jsonb_build_object('lv1', (n % 12)::int, 'lv2', (n % 5)::int))
    from g
  `);

  // 録画：直近14日は変換済み、直近2日はDRも残っている。残している番組は100本
  await db.execute(sql`
    insert into recordings (program_id, origin, mirakc_recorder, mirakc_record_id, recorded_from)
    select id, 'reservation', 'rec', id - 700000000000, start_at
    from programs where start_at >= timestamptz '2026-10-24 00:00:00+09' and start_at < timestamptz '2026-11-08 00:00:00+09'
  `);
  await db.execute(sql`
    insert into program_media (program_id, recording_id, kind, status, quality, path, duration_ms, recorded_from, expires_at)
    select p.id, r.id, 'converted', 'ready', 'standard', '/srv/archive/' || p.id || '.ts', 2100000, p.start_at,
           p.start_at + interval '14 days'
    from programs p join recordings r on r.program_id = p.id
    where p.start_at >= timestamptz '2026-10-24 00:00:00+09' and p.start_at < timestamptz '2026-11-08 00:00:00+09'
  `);
  await db.execute(sql`
    insert into program_media (program_id, recording_id, kind, status, duration_ms, recorded_from, estimated_overwrite_at)
    select p.id, r.id, 'broadcast', 'available', 2100000, p.start_at, p.start_at + interval '2 days'
    from programs p join recordings r on r.program_id = p.id
    where p.start_at >= timestamptz '2026-11-06 00:00:00+09' and p.start_at < timestamptz '2026-11-08 00:00:00+09'
  `);
  await db.execute(sql`
    insert into keeps (program_id)
    select program_id from program_media where kind = 'converted' and mod(id, 400) = 0
  `);
  // 持ち主は共通（NULL）。人を選ばない問い合わせにも残した番組が出る
  await db.execute(
    sql`insert into keep_owners (program_id, user_id) select program_id, null from keeps`,
  );

  // 字幕：直近14日の録画に480行ずつ（約215万行）。文は乱数（md5）から作り、「ラーメン」は2,000行に1行、
  // 「野球」（2文字）は300行に1行。字幕の時刻は4.5秒おき
  await db.execute(sql`
    insert into recording_captions (recording_id, status, method_version, origin_pts, line_count)
    select r.id, 'done', 1, 1000000, ${CAPTION_LINES_PER_RECORDING} from recordings r
  `);
  await db.execute(sql`
    insert into caption_lines (recording_id, start_ms, text)
    select r.id, i * 4500,
      case
        when abs(hashtext(r.id || ':' || i)) % 2000 = 0 then '駅前のラーメン店に行列'
        when abs(hashtext(r.id || ':' || i)) % 300 = 0 then '昨夜の野球中継の結果'
        else left(translate(md5((r.id * 1000 + i)::text), '0123456789abcdef', 'あいうえおかきくけこさしすせそた'), 8)
          || left(translate(md5(((r.id * 1000 + i) * 7)::text), '0123456789abcdef', 'ちつてとなにぬねのはひふへほまみ'), 8)
      end
    from recordings r cross join generate_series(0, ${CAPTION_LINES_PER_RECORDING - 1}) as i
  `);
  // CM解析：偶数番号の録画に、3分おきに60秒のCM（12区間）。局ごとに使用中のロゴ
  await db.execute(sql`
    insert into cm_logos (channel_id, version, status, frame_width, frame_height, lgd, lgd_sha256, activated_at)
    select id, 1, 'active', 1440, 1080, '\\x00'::bytea, repeat('0', 64), now() from channels
  `);
  await db.execute(sql`
    insert into cm_analyses (recording_id, logo_id, status, method_version, origin_pts, segments, match_rate)
    select r.id, g.id, 'done', 2, 1000000,
      (select jsonb_agg(jsonb_build_object('startMs', k * 180000 + 120000, 'endMs', k * 180000 + 180000))
         from generate_series(0, 11) as k),
      0.8
    from recordings r
    join programs p on p.id = r.program_id
    join cm_logos g on g.channel_id = p.channel_id
    where r.id % 2 = 0
  `);
  await db.execute(sql`analyze caption_lines`);

  // シリーズ：実際の判定（workerと同じ関数）で、番組名と局・曜日・時刻から付ける
  const startedAt = Date.now();
  let judged = 0;
  for (;;) {
    const n = await backfillSeries(db, 2000);
    judged += n;
    if (n === 0) break;
  }
  backfillMs = Date.now() - startedAt;
  expect(judged).toBe(CHANNELS * DAYS * PER_DAY);
  await db.execute(sql`analyze`);
}, 600_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('準備', () => {
  it('1年分の番組が入っている', async () => {
    const [row] = await db.execute<{ n: number }>(sql`select count(*)::int as n from programs`);
    expect(row?.n).toBe(CHANNELS * DAYS * PER_DAY);
  });
});

interface Explained {
  /** 計画の文字列（索引の名前を探すのに使う） */
  plan: string;
  /** 実行時間（ミリ秒）。問い合わせごとに{@link MEASURE_RUNS}回測った最小で、問い合わせが複数あれば最大 */
  maxMs: number;
}

/**
 * 1つの問い合わせを測る回数。CIのrunnerはほかのジョブとCPUを取り合い、1回だけでは数倍に揺れるので、最小を取る。
 * 索引が効かなくなったような本物の遅れは、どの回も遅いので見逃さない
 */
const MEASURE_RUNS = 3;

/** `run`が発行したSELECTを、同じ引数でEXPLAIN ANALYZEにかける */
async function explain(run: () => Promise<unknown>): Promise<Explained> {
  issued.length = 0;
  await run();
  const queries = issued.filter((q) => /^\s*(select|with)/i.test(q.query)).map((q) => ({ ...q }));
  let plan = '';
  let maxMs = 0;
  for (const { query, params } of queries) {
    let bestMs = Number.POSITIVE_INFINITY;
    for (let i = 0; i < MEASURE_RUNS; i += 1) {
      const rows = await db.$client.unsafe(
        `explain (analyze, format text) ${query}`,
        params as never[],
      );
      const text = rows.map((r) => String(r['QUERY PLAN'])).join('\n');
      if (i === 0) plan += `${text}\n`;
      const match = /Execution Time: ([\d.]+) ms/.exec(text);
      bestMs = Math.min(bestMs, match === null ? 0 : Number(match[1]));
    }
    maxMs = Math.max(maxMs, bestMs);
  }
  return { plan, maxMs };
}

/** 字幕だけの表（音声の行を足す前）で測った時間。音声の行を足したあとと同じ実行の中で比べる */
const baseline = { ramen: 0, yakyu: 0 };

const report = (label: string, result: Explained) => {
  console.info(`[性能] ${label}: ${result.maxMs.toFixed(1)} ms`);
};

describe('検索（番組情報。pg_trgmの索引）', () => {
  it('3文字以上の語は索引を使い、速い', async () => {
    const rare = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', in: 'info', q: '希少語' })),
    );
    report('検索「希少語」（約6本）', rare);
    expect(rare.plan).toContain('programs_search_text_trgm_idx');
    expect(rare.maxMs).toBeLessThan(300);

    const ramen = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', in: 'info', q: 'ラーメン' })),
    );
    report('検索「ラーメン」（約234本）', ramen);
    expect(ramen.plan).toContain('programs_search_text_trgm_idx');
    expect(ramen.maxMs).toBeLessThan(300);
  });

  it('結果が正しい（約234本、再生できる番組が先の最初のページ）', async () => {
    const page = await searchPrograms(
      db,
      parseSearchFilter({ playable: '0', in: 'info', q: 'ラーメン' }),
    );
    expect(page.total).toBe(Math.ceil((CHANNELS * DAYS * PER_DAY) / 500));
    expect(page.items).toHaveLength(20);
    // 再生できる番組を新しい順、放送予定を近い順、残りを新しい順
    const now = new Date();
    const ranks = page.items.map((item) => searchRank(item, now));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    for (const rank of [0, 1, 2]) {
      const times = page.items
        .filter((item) => searchRank(item, now) === rank)
        .map((item) => item.startAt.getTime());
      expect(times).toEqual([...times].sort((a, b) => (rank === 1 ? a - b : b - a)));
    }
  });

  it('語を足して絞っても、局やジャンルや再生できるものを重ねても索引を使う', async () => {
    const narrowed = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({
          in: 'info',
          q: 'ラーメン 特集',
          genre: '3',
          playable: '1',
          from: '2026-10-01',
        }),
      ),
    );
    report('検索「ラーメン 特集」＋ジャンル・再生できるもののみ・日付', narrowed);
    expect(narrowed.maxMs).toBeLessThan(500);
  });

  it('語が空で条件だけ（局・ジャンル・日付）でも、索引を使って速い', async () => {
    const byChannel = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', channel: '1' })),
    );
    report('条件だけ：局', byChannel);
    expect(byChannel.plan).toMatch(/programs_(channel_id_start_at|start_at)_idx/);
    expect(byChannel.maxMs).toBeLessThan(500);

    const byGenre = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', genre: '3' })),
    );
    report('条件だけ：ジャンル', byGenre);
    expect(byGenre.maxMs).toBeLessThan(800);

    const byDate = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({ playable: '0', from: '2026-10-25', to: '2026-11-05' }),
      ),
    );
    report('条件だけ：日付', byDate);
    expect(byDate.plan).toMatch(/programs_start_at_idx|programs_channel_id_start_at_idx/);
    expect(byDate.maxMs).toBeLessThan(500);
  });

  it('2文字の語は索引が効かない（全件を調べる）が、1年分でも許せる速さ', async () => {
    const two = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', in: 'info', q: '野球' })),
    );
    report('検索「野球」（2文字）', two);
    expect(two.maxMs).toBeLessThan(1500);
  });

  it('局の絞り込みを重ねると、さらに速い', async () => {
    const result = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({
          playable: '0',
          in: 'info',
          q: '野球',
          channel: '1',
          from: '2026-11-01',
        }),
      ),
    );
    report('検索「野球」＋局・日付', result);
    expect(result.maxMs).toBeLessThan(500);
  });
});

describe('字幕の検索（約230万行）', () => {
  it('字幕の行数（4,800録画 × 480行）', async () => {
    const [row] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from caption_lines`,
    );
    expect(row?.n).toBe(4800 * CAPTION_LINES_PER_RECORDING);
  });

  it('3文字以上の語（約1,200行）は索引を使い、CMの区間の突き合わせ込みで速い', async () => {
    const only = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: 'ラーメン', in: 'captions' })),
    );
    report('字幕「ラーメン」（字幕のみ。件数・一覧・場面・場面の数の最大）', only);
    baseline.ramen = only.maxMs;
    expect(only.plan).toContain('caption_lines_norm_trgm_idx');
    expect(only.maxMs).toBeLessThan(300);

    const both = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: 'ラーメン' })),
    );
    report('字幕「ラーメン」（番組情報と字幕の両方）', both);
    expect(both.plan).toContain('caption_lines_norm_trgm_idx');
    expect(both.plan).toContain('programs_search_text_trgm_idx');
    expect(both.maxMs).toBeLessThan(300);

    const page = await searchPrograms(
      db,
      parseSearchFilter({ playable: '0', q: 'ラーメン', in: 'captions' }),
    );
    // 当たる行は約1,200。偶数番号の録画の、CMの区間（36分のうち12分）の行が外れる（約1,000）
    expect(page.sceneTotal).toBeGreaterThan(800);
    expect(page.sceneTotal).toBeLessThan(1200);
    expect(page.scenes.size).toBeGreaterThan(0);
  });

  it('3文字以上の語を足す・絞り込みを重ねても索引を使い、速い', async () => {
    const result = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({
          q: '駅前のラーメン ラーメン店に行列',
          in: 'captions',
          channel: '1',
          from: '2026-10-28',
          playable: '1',
        }),
      ),
    );
    report('字幕「駅前のラーメン ラーメン店に行列」＋局・日付・再生できるもののみ', result);
    expect(result.maxMs).toBeLessThan(300);
  });

  it('2文字の語（約7,000行。索引が効かず全件を読む）も、生成列normで1問い合わせ1秒未満', async () => {
    const result = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: '野球', in: 'captions' })),
    );
    report('字幕「野球」（2文字、字幕のみ。3つの問い合わせのうち最大）', result);
    baseline.yakyu = result.maxMs;
    // 行ごとにnormalizeが走ると1秒を超える。他の試験と並べて走らせると600 msまで出るので、余裕を見る
    expect(result.maxMs).toBeLessThan(900);

    const mixed = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: 'ラーメン 行列', in: 'captions' })),
    );
    report('字幕「ラーメン 行列」（2文字の語が混じる）', mixed);
    expect(mixed.maxMs).toBeLessThan(900);

    const narrowed = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({
          playable: '0',
          q: '野球',
          in: 'captions',
          channel: '1',
          from: '2026-11-01',
        }),
      ),
    );
    report('字幕「野球」＋局・日付', narrowed);
    expect(narrowed.maxMs).toBeLessThan(900);
  });

  it('表と索引の大きさ', async () => {
    const [row] = await db.execute<{ heap: string; idx: string; total: string; norm: string }>(sql`
      select pg_size_pretty((select sum(pg_column_size(norm)) from caption_lines)) as norm,
             pg_size_pretty(pg_table_size('caption_lines')) as heap,
             pg_size_pretty(pg_indexes_size('caption_lines')) as idx,
             pg_size_pretty(pg_total_relation_size('caption_lines')) as total`);
    console.info(
      `[性能] caption_linesの大きさ 表${row?.heap}（うちnorm列${row?.norm}）、索引${row?.idx}、合計${row?.total}`,
    );
  });

  it('normはtextと同じ式の値になっている', async () => {
    const [row] = await db.execute<{ bad: number }>(sql`
      select count(*) filter (where norm is distinct from lower(normalize(text, NFKC)))::int as bad
      from caption_lines`);
    expect(row?.bad).toBe(0);
  });
});

describe('字幕と音声を合わせた検索（約460万行）', () => {
  beforeAll(async () => {
    // 音声の文字起こし：同じ録画すべてに480行ずつ（約230万行）。字幕のみの試験（上）のあとに足して、同じ実行の中で比べる。文の作り方は字幕と同じで、乱数の種だけ変える。
    // 「ラーメン」は2,000行に1行、「野球」（2文字）は300行に1行、「駅前のラーメン店に行列」は字幕のみ（音声には入れない）
    await db.execute(sql`
    insert into recording_transcripts (recording_id, status, method_version, origin_pts, line_count)
    select r.id, 'done', 1, 1000000, ${AUDIO_LINES_PER_RECORDING} from recordings r
  `);
    await db.execute(sql`
    insert into caption_lines (recording_id, source, start_ms, text)
    select r.id, 'audio', i * 4500,
      case
        when abs(hashtext('a' || r.id || ':' || i)) % 2000 = 0 then '今日はラーメンを食べに来ました'
        when abs(hashtext('a' || r.id || ':' || i)) % 300 = 1 then '去年の野球の話をしましょう'
        else left(translate(md5((r.id * 1000 + i + 7)::text), '0123456789abcdef', 'あいうえおかきくけこさしすせそた'), 8)
          || left(translate(md5(((r.id * 1000 + i) * 11)::text), '0123456789abcdef', 'ちつてとなにぬねのはひふへほまみ'), 8)
      end
    from recordings r cross join generate_series(0, ${AUDIO_LINES_PER_RECORDING - 1}) as i
  `);
    await db.execute(sql`analyze caption_lines`);
  }, 600_000);

  it('3文字以上の語は、音声の行が増えても索引を使い、CMの区間の突き合わせ込みで速い', async () => {
    const audio = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: 'ラーメン', in: 'audio' })),
    );
    report(
      `音声「ラーメン」（音声のみ。件数・一覧・場面・場面の数の最大。字幕のみの表では${baseline.ramen.toFixed(1)} ms）`,
      audio,
    );
    expect(audio.plan).toContain('caption_lines_norm_trgm_idx');
    expect(audio.maxMs).toBeLessThan(300);

    const both = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({ playable: '0', q: 'ラーメン', in: ['captions', 'audio'] }),
      ),
    );
    report('字幕と音声「ラーメン」（字幕・音声）', both);
    expect(both.plan).toContain('caption_lines_norm_trgm_idx');
    expect(both.maxMs).toBeLessThan(400);

    const all = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: 'ラーメン' })),
    );
    report('すべて「ラーメン」（番組情報・字幕・音声）', all);
    expect(all.plan).toContain('caption_lines_norm_trgm_idx');
    expect(all.plan).toContain('programs_search_text_trgm_idx');
    expect(all.maxMs).toBeLessThan(400);

    // 字幕の行と音声の行の両方が、場面に出る
    const page = await searchPrograms(
      db,
      parseSearchFilter({ playable: '0', q: 'ラーメン', in: 'audio' }),
    );
    expect(page.sceneTotal).toBeGreaterThan(800);
    expect(page.hasAudioScenes).toBe(true);
    const mixed = await searchPrograms(db, parseSearchFilter({ playable: '0', q: 'ラーメン' }));
    expect(mixed.sceneTotal).toBeGreaterThan(page.sceneTotal);
  });

  it('字幕のみの検索（音声の行は読まない）も、音声の行を足したあとで、索引を使い続ける', async () => {
    const ramen = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: 'ラーメン', in: 'captions' })),
    );
    report(
      `字幕のみ「ラーメン」（音声の行を足したあと。足す前は${baseline.ramen.toFixed(1)} ms）`,
      ramen,
    );
    expect(ramen.plan).toContain('caption_lines_norm_trgm_idx');
    expect(ramen.maxMs).toBeLessThan(300);

    const yakyu = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: '野球', in: 'captions' })),
    );
    report(
      `字幕のみ「野球」（音声の行を足したあと。足す前は${baseline.yakyu.toFixed(1)} ms）`,
      yakyu,
    );
    expect(yakyu.maxMs).toBeLessThan(1200);
  });

  it('語を足す・絞り込みを重ねても、速い', async () => {
    const result = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({
          q: '今日はラーメン ラーメンを食べに',
          in: ['captions', 'audio'],
          channel: '1',
          from: '2026-10-28',
          playable: '1',
        }),
      ),
    );
    report('字幕と音声「今日はラーメン ラーメンを食べに」＋局・日付・再生できるもののみ', result);
    expect(result.maxMs).toBeLessThan(400);
  });

  it('2文字の語（索引が効かず全件を読む）は、音声の行ぶん増えても、生成列normで1問い合わせ2秒未満', async () => {
    const two = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({ playable: '0', q: '野球', in: ['captions', 'audio'] }),
      ),
    );
    report(
      `字幕と音声「野球」（2文字。3つの問い合わせのうち最大。字幕のみの表では${baseline.yakyu.toFixed(1)} ms）`,
      two,
    );
    expect(two.maxMs).toBeLessThan(1800);

    const narrowed = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({
          q: '野球',
          in: ['captions', 'audio'],
          channel: '1',
          from: '2026-11-01',
        }),
      ),
    );
    report('字幕と音声「野球」＋局・日付', narrowed);
    expect(narrowed.maxMs).toBeLessThan(900);
  });

  it('再生画面のカード（1番組）の場面は、音声の行を足しても速い', async () => {
    const [row] = await db.execute<{ id: number }>(sql`
      select program_id as id from recordings order by id desc limit 1`);
    const result = await explain(() =>
      loadProgramScenes(db, row?.id ?? 0, ['野球'], ['caption', 'audio']),
    );
    report('カード「野球」（1番組、字幕と音声）', result);
    expect(result.maxMs).toBeLessThan(900);
  });
});

describe('字幕・音声・テロップを合わせた検索（約690万行）', () => {
  beforeAll(async () => {
    // テロップ：同じ録画すべてに480行ずつ（約230万行。実際は3ジャンルの番組のみなので、これは多めの見込み）。
    // 設計は「対象のジャンルでは字幕の行の1〜2倍」（docs/design/transcript-search.md §8.5）。文の作り方は字幕・音声と同じで、乱数の種だけ変える
    await db.execute(sql`
    insert into recording_telops (recording_id, status, method_version, origin_pts, line_count)
    select r.id, 'done', 1, 1000000, ${AUDIO_LINES_PER_RECORDING} from recordings r
  `);
    await db.execute(sql`
    insert into caption_lines (recording_id, source, start_ms, text)
    select r.id, 'telop', i * 4500,
      case
        when abs(hashtext('t' || r.id || ':' || i)) % 2000 = 0 then '名物ラーメン特集 行列必至'
        when abs(hashtext('t' || r.id || ':' || i)) % 300 = 1 then '野球 開幕戦の結果'
        when abs(hashtext('t' || r.id || ':' || i)) % 2000 = 7 then '限定グツズ販売'
        else left(translate(md5((r.id * 1000 + i + 13)::text), '0123456789abcdef', 'あいうえおかきくけこさしすせそた'), 8)
          || left(translate(md5(((r.id * 1000 + i) * 17)::text), '0123456789abcdef', 'ちつてとなにぬねのはひふへほまみ'), 8)
      end
    from recordings r cross join generate_series(0, ${AUDIO_LINES_PER_RECORDING - 1}) as i
  `);
    await db.execute(sql`analyze caption_lines`);
  }, 600_000);

  it('3文字以上の語は、テロップの行が増えても索引を使い、CMの区間の突き合わせ込みで速い', async () => {
    const telop = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: 'ラーメン', in: 'telop' })),
    );
    report('テロップ「ラーメン」（テロップのみ。件数・一覧・場面・場面の数の最大）', telop);
    // 「ラーメン」はそろえる対象のかなを含まないので、テロップの行も字幕・音声と同じ`norm`の索引で探す
    expect(telop.plan).toContain('caption_lines_norm_trgm_idx');
    expect(telop.maxMs).toBeLessThan(300);

    const all = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: 'ラーメン' })),
    );
    report('すべて「ラーメン」（番組情報・字幕・音声・テロップ）', all);
    expect(all.plan).toContain('caption_lines_norm_trgm_idx');
    expect(all.plan).toContain('programs_search_text_trgm_idx');
    expect(all.maxMs).toBeLessThan(500);

    // 「グッズ」は、読み誤った「グツズ」のテロップに当たる（小さいかなと大きいかなを同じとみなす）。
    // 字幕・音声は`norm`の索引、テロップは小さいかなをそろえた部分索引で、BitmapOrで合わせる
    const fold = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: 'グッズ' })),
    );
    report('すべて「グッズ」（テロップは小さいかなをそろえて探す）', fold);
    expect(fold.plan).toContain('caption_lines_norm_trgm_idx');
    expect(fold.plan).toContain('caption_lines_telop_fold_trgm_idx');
    expect(fold.maxMs).toBeLessThan(500);
    const folded = await searchPrograms(
      db,
      parseSearchFilter({ playable: '0', q: 'グッズ', in: 'telop' }),
    );
    expect(folded.sceneTotal).toBeGreaterThan(100);

    const page = await searchPrograms(
      db,
      parseSearchFilter({ playable: '0', q: 'ラーメン', in: 'telop' }),
    );
    expect(page.sceneTotal).toBeGreaterThan(800);
    expect(page.hasTelopScenes).toBe(true);
    expect(page.hasAudioScenes).toBe(false);
  });

  it('字幕と音声のみの検索（テロップの行は読まない）は、テロップの行を足したあとも索引を使い続ける', async () => {
    const result = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({ playable: '0', q: 'ラーメン', in: ['captions', 'audio'] }),
      ),
    );
    report('字幕と音声「ラーメン」（テロップの行を足したあと）', result);
    expect(result.plan).toContain('caption_lines_norm_trgm_idx');
    expect(result.maxMs).toBeLessThan(400);
  });

  it('2文字の語（索引が効かず全件を読む）は、テロップの行ぶん増えても1問い合わせ3秒未満', async () => {
    const two = await explain(() =>
      searchPrograms(db, parseSearchFilter({ playable: '0', q: '野球' })),
    );
    report('すべて「野球」（2文字。3つの問い合わせのうち最大）', two);
    expect(two.maxMs).toBeLessThan(3000);

    const narrowed = await explain(() =>
      searchPrograms(
        db,
        parseSearchFilter({ playable: '0', q: '野球', channel: '1', from: '2026-11-01' }),
      ),
    );
    report('すべて「野球」＋局・日付', narrowed);
    // 絞り込んでも全件の場合より遅くならない。絶対の値はCIの混み具合で揺れるため、全件と同じ上限にする
    expect(narrowed.maxMs).toBeLessThan(3000);
  });

  it('再生画面のカード（1番組）の場面は、テロップの行を足しても速い', async () => {
    const [row] = await db.execute<{ id: number }>(sql`
      select program_id as id from recordings order by id desc limit 1`);
    const result = await explain(() =>
      loadProgramScenes(db, row?.id ?? 0, ['野球'], ['caption', 'audio', 'telop']),
    );
    report('カード「野球」（1番組、字幕・音声・テロップ）', result);
    expect(result.maxMs).toBeLessThan(900);
  });
});

describe('録画一覧', () => {
  it('新しい順（絞り込みなし）', async () => {
    const result = await explain(() => listProgramPage(db, defaultProgramFilter(), userId));
    report('録画一覧 新しい順', result);
    expect(result.maxMs).toBeLessThan(500);
  });

  it('古い順・消える日が近い順', async () => {
    const old = await explain(() => listProgramPage(db, defaultProgramFilter({ sort: 'old' })));
    report('録画一覧 古い順', old);
    expect(old.maxMs).toBeLessThan(500);
    const expiry = await explain(() =>
      listProgramPage(db, defaultProgramFilter({ sort: 'expiry' })),
    );
    report('録画一覧 消える日が近い順', expiry);
    expect(expiry.maxMs).toBeLessThan(800);
  });

  it('ジャンル・局・日付で絞る', async () => {
    const result = await explain(() =>
      listProgramPage(
        db,
        defaultProgramFilter({
          genre: { lv1: 3, lv2: null },
          channelId: 1,
          from: '2026-10-25',
          to: '2026-11-05',
        }),
      ),
    );
    report('録画一覧 ジャンル・局・日付', result);
    expect(result.maxMs).toBeLessThan(500);
  });

  it('シリーズで絞る（索引programs (series_id, start_at)）', async () => {
    const [row] = await db.execute<{ id: number }>(
      sql`select series_id::int as id from program_media m join programs p on p.id = m.program_id
          where p.series_id is not null group by series_id order by count(*) desc limit 1`,
    );
    const result = await explain(() =>
      listProgramPage(db, defaultProgramFilter({ seriesId: row?.id ?? 0 })),
    );
    report('録画一覧 シリーズ', result);
    expect(result.plan).toContain('programs_series_id_start_at_idx');
    expect(result.maxMs).toBeLessThan(500);
  });

  it('分類の件数：ジャンル・局・シリーズ・日付', async () => {
    for (const axis of ['genre', 'channel', 'series', 'date'] as const) {
      const result = await explain(() => programFacets(db, defaultProgramFilter({ axis })));
      report(`分類の件数${axis}`, result);
      expect(result.maxMs).toBeLessThan(1000);
    }
  });
});

describe('シリーズの判定', () => {
  it('1年分（約11.7万本）の判定を拾い直す時間', () => {
    console.info(`[性能] シリーズの判定11.7万本: ${(backfillMs / 1000).toFixed(1)}秒`);
    expect(backfillMs).toBeLessThan(300_000);
  });

  it('同じ名前・局・曜日・時刻の近さで、同じシリーズになる', async () => {
    const rows = await db.execute<{ series: number; programs: number }>(
      sql`select count(*)::int as series, max(c)::int as programs
          from (select series_id, count(*) as c from programs group by series_id) t`,
    );
    console.info(`[性能] シリーズの数: ${rows[0]?.series ?? 0}、最大${rows[0]?.programs ?? 0}本`);
    expect(rows[0]?.series).toBeGreaterThan(0);
  });
});
