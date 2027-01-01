import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  captionLines,
  channels,
  cmAnalyses,
  cmLogos,
  createDb,
  programMedia,
  programs,
  recordingCaptions,
  recordingTelops,
  recordingTranscripts,
  runMigrations,
  storages,
  writeSetting,
} from '@mirune/shared/db';
import { CM_METHOD_VERSION } from '@mirune/shared/domain';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';
import { loadSceneCardState, telopSearchAvailable } from './audio-search';
import { CARD_SCENES_LIMIT, hasProgramCaptions, loadProgramScenes } from './caption-search';
import { loadProgramTranscript } from './program-transcript';
import { parseSearchFilter, searchPrograms } from './search';

/*
 * 字幕の検索（docs/design/caption-search.md §5）：当たり方、絞り込みとページ送り、CMの区間の字幕が当たらないこと、
 * 場面の位置（線の秒）。本物のPostgres。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelA = 0;
let channelB = 0;
let channelC = 0;
let channelD = 0;
let seq = 0;
const id: Record<string, number> = {};
/** 録画の番号（番組のキーごと）。CMの解析を足すのに使う */
const recordingOf: Record<string, number> = {};
/** 局とバージョンごとのロゴ */
const logos = new Map<string, number>();

const MIN = 60_000;
/** 字幕の時刻の原点（読んだ実体の最初の映像PTS） */
const CAP_ORIGIN = 1_036_000;

async function addChannel(serviceId: number, name: string): Promise<number> {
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
      sortOrder: serviceId,
    })
    .returning({ id: channels.id });
  if (row === undefined) throw new Error('局を作れなかった');
  return row.id;
}

interface Spec {
  key: string;
  channel: number;
  name: string;
  start: string;
  description?: string;
  /** [原点からのミリ秒, 字幕の文] */
  lines: [number, string][];
  /** 実体の再生の原点（なければ変換済みのみで、この値） */
  playOrigin?: number | null;
  /** DR（放送画質）も残っている。再生の原点は`drOrigin` */
  dr?: boolean;
  drOrigin?: number | null;
  /** 字幕の原点（既定CAP_ORIGIN） */
  capOrigin?: number;
}

async function addProgram(spec: Spec): Promise<void> {
  seq += 1;
  const programId = 800_000_000_000 + seq;
  const startAt = new Date(`${spec.start}:00+09:00`);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id: programId,
      mirakcProgramId: programId,
      channelId: spec.channel,
      eventId: seq,
      startAt,
      endAt: new Date(startAt.getTime() + 30 * MIN),
      durationMs: 30 * MIN,
      name: spec.name,
      description: spec.description ?? null,
      genres: [{ lv1: 1, lv2: 0 }],
    });
  id[spec.key] = programId;
  const converted = await withRecording(db, {
    programId,
    kind: 'converted',
    status: 'ready',
    quality: 'standard',
    path: `/srv/archive/${seq}.ts`,
    durationMs: 30 * MIN,
    playOriginPts: spec.playOrigin === undefined ? 1_000_000 : spec.playOrigin,
    mirakcRecorder: 'ch_x',
    mirakcRecordId: seq,
    origin: 'reservation',
    recordedFrom: startAt,
  });
  await db.insert(programMedia).values(converted);
  recordingOf[spec.key] = converted.recordingId;
  if (spec.dr === true) {
    await db.insert(programMedia).values(
      await withRecording(db, {
        programId,
        recordingId: converted.recordingId,
        kind: 'broadcast',
        status: 'copied',
        durationMs: 30 * MIN,
        playOriginPts: spec.drOrigin === undefined ? CAP_ORIGIN : spec.drOrigin,
        recordedFrom: startAt,
      }),
    );
  }
  await db.insert(recordingCaptions).values({
    recordingId: converted.recordingId,
    status: 'done',
    methodVersion: 1,
    originPts: spec.capOrigin ?? CAP_ORIGIN,
    lineCount: spec.lines.length,
  });
  if (spec.lines.length > 0) {
    await db.insert(captionLines).values(
      spec.lines.map(([startMs, text]) => ({
        recordingId: converted.recordingId,
        startMs,
        text,
      })),
    );
  }
}

/** 局がロゴを使っていて、録画のCMの区間（原点はCM解析の原点）を持つ */
async function addCm(
  key: string,
  channel: number,
  segments: { startMs: number; endMs: number }[],
  over: { originPts?: number; logoStatus?: 'active' | 'retired'; logoVersion?: number } = {},
): Promise<number> {
  const version = over.logoVersion ?? 1;
  const logoKey = `${channel}:${version}`;
  let logoId = logos.get(logoKey);
  if (logoId === undefined) {
    const [logo] = await db
      .insert(cmLogos)
      .values({
        channelId: channel,
        version,
        status: over.logoStatus ?? 'active',
        frameWidth: 1440,
        frameHeight: 1080,
        lgd: Buffer.from('x'),
        lgdSha256: '0'.repeat(64),
        activatedAt: new Date(),
      })
      .returning({ id: cmLogos.id });
    if (logo === undefined) throw new Error('ロゴの行を作れなかった');
    logoId = logo.id;
    logos.set(logoKey, logoId);
  }
  await db.insert(cmAnalyses).values({
    recordingId: recordingOf[key] ?? 0,
    logoId,
    status: 'done',
    methodVersion: CM_METHOD_VERSION,
    originPts: over.originPts ?? CAP_ORIGIN,
    segments,
    matchRate: 0.8,
  });
  return logoId;
}

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 6 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  channelA = await addChannel(1001, 'こもれびテレビ');
  channelB = await addChannel(1002, 'ほしぞらテレビ');
  channelC = await addChannel(1003, 'ひなたテレビ');
  channelD = await addChannel(1004, 'つきあかりテレビ');

  // 町中華：説明に「ラーメン」、字幕にもある（場面3つ）。DRの原点は字幕の原点と同じ
  await addProgram({
    key: 'chuka',
    channel: channelA,
    name: '町中華めぐり',
    start: '2026-11-05 21:00',
    description: '名物のラーメンと餃子を味わう。',
    lines: [
      [728_000, 'この店のラーメン、スープは創業当時から変えていないんです'],
      [1_540_000, '次は醤油ラーメンで有名なあの店へ'],
      [60_000, '餃子も人気です'],
    ],
    dr: true,
  });
  // 夕方ニュース：番組情報には何もなく、字幕のみ。変換済みの原点は字幕の原点より0.4秒前
  await addProgram({
    key: 'news',
    channel: channelB,
    name: '夕方ニュース',
    start: '2026-11-04 18:00',
    lines: [
      [1_062_000, '朝から行列ができるラーメン店が、駅前に新しく'],
      [1_100_000, '次はスポーツです'],
    ],
    playOrigin: 1_000_000,
  });
  // 語ごとに別の行：「ラーメン」と「駅前」が別の行
  await addProgram({
    key: 'split',
    channel: channelA,
    name: '街角リポート',
    start: '2026-11-03 12:00',
    lines: [
      [10_000, '行列のできるラーメンの話題'],
      [900_000, '駅前の再開発について'],
    ],
  });
  // 番組情報のみ（字幕に語はない）
  await addProgram({
    key: 'infoOnly',
    channel: channelA,
    name: 'ラーメン大百科',
    start: '2026-11-02 12:00',
    lines: [[5_000, 'こんにちは']],
  });
  // CM：CMの区間（90〜150秒）に「ラーメン」の字幕がある番組（本編には出てこない）
  await addProgram({
    key: 'cmOnly',
    channel: channelA,
    name: 'ドラマ第1話',
    start: '2026-11-01 21:00',
    lines: [
      [100_000, 'ラーメンのCMです'],
      [200_000, '本編のセリフです'],
    ],
  });
  await addCm('cmOnly', channelA, [{ startMs: 90_000, endMs: 150_000 }]);
  // CMと本編の両方に「ラーメン」がある番組
  await addProgram({
    key: 'cmMixed',
    channel: channelB,
    name: 'ドラマ第2話',
    start: '2026-10-31 21:00',
    lines: [
      [100_000, 'CMのラーメン'],
      [400_000, '本編のラーメンの場面'],
    ],
  });
  await addCm('cmMixed', channelB, [{ startMs: 90_000, endMs: 150_000 }]);
  // CMの区間の原点が字幕の原点と違う：区間の頭（90,000）は字幕の時刻で89,900（0.1秒の差）。
  // 字幕の時刻89,950の行は、原点の差を直すとCMの中。89,850は手前
  await addProgram({
    key: 'cmOrigin',
    channel: channelA,
    name: 'ドラマ第3話',
    start: '2026-10-30 21:00',
    lines: [
      [89_950, 'ラーメンの境目'],
      [89_850, 'ラーメンの直前'],
    ],
    capOrigin: CAP_ORIGIN,
  });
  await addCm('cmOrigin', channelA, [{ startMs: 90_000, endMs: 150_000 }], {
    // CM解析の原点は字幕の原点より0.1秒早い（同じ時刻が、CMの時刻では0.1秒あと）
    originPts: CAP_ORIGIN - 9_000,
  });
  // 局がロゴを使うのをやめた（使用中のロゴがない）録画は、CMを外さない
  await addProgram({
    key: 'cmRetired',
    channel: channelC,
    name: 'ドラマ第4話',
    start: '2026-10-29 21:00',
    lines: [[100_000, 'ラーメンのCM']],
  });
  await addCm('cmRetired', channelC, [{ startMs: 90_000, endMs: 150_000 }], {
    logoStatus: 'retired',
  });
  // 使用中のロゴで、安全側の規則により使わないと決めた録画は、古いロゴ（retired）のCMも使わない
  await addProgram({
    key: 'cmRejected',
    channel: channelD,
    name: 'ドラマ第5話',
    start: '2026-10-28 21:00',
    lines: [[100_000, 'ラーメンのCM']],
  });
  await addCm('cmRejected', channelD, [{ startMs: 90_000, endMs: 150_000 }], {
    logoStatus: 'retired',
  });
  const [activeD] = await db
    .insert(cmLogos)
    .values({
      channelId: channelD,
      version: 2,
      status: 'active',
      frameWidth: 1440,
      frameHeight: 1080,
      lgd: Buffer.from('x'),
      lgdSha256: '0'.repeat(64),
      activatedAt: new Date(),
    })
    .returning({ id: cmLogos.id });
  await db.insert(cmAnalyses).values({
    recordingId: recordingOf.cmRejected ?? 0,
    logoId: activeD?.id ?? 0,
    status: 'skipped',
    skipReason: 'logo_absent',
    methodVersion: CM_METHOD_VERSION,
    originPts: CAP_ORIGIN,
    matchRate: 0.1,
  });
  // 局に使用中のロゴがあり、その録画にはまだ使用中のロゴの解析がない：古いロゴ（retired）のdoneのCMを使う
  await addProgram({
    key: 'cmOld',
    channel: channelB,
    name: 'ドラマ第6話',
    start: '2026-10-27 21:00',
    lines: [[100_000, 'ラーメンのCM']],
  });
  await addCm('cmOld', channelB, [{ startMs: 90_000, endMs: 150_000 }], {
    logoStatus: 'retired',
    logoVersion: 3,
  });
}, 120_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
});

const search = (query: Record<string, string | string[]>) =>
  searchPrograms(db, parseSearchFilter({ playable: '0', ...query }));
const keys = (page: { items: { id: number }[] }): string[] =>
  page.items.map((item) => Object.entries(id).find(([, v]) => v === item.id)?.[0] ?? '?');
/** 順番に関わらない比べ */
const set = (page: { items: { id: number }[] }): Set<string> => new Set(keys(page));

/** 「ラーメン」が本編の字幕に当たる番組（CMの区間の字幕は含まない） */
const CAPTION_RAMEN = ['chuka', 'news', 'split', 'cmMixed', 'cmOrigin', 'cmRetired', 'cmRejected'];

describe('当たり方', () => {
  it('両方（既定）：番組情報で当たる番組も、字幕で当たる番組も出る', async () => {
    const page = await search({ q: 'ラーメン' });
    expect(set(page)).toEqual(new Set([...CAPTION_RAMEN, 'infoOnly']));
  });

  it('番組情報のみ（in=info）：字幕では探さない', async () => {
    const page = await search({ q: 'ラーメン', in: 'info' });
    expect(set(page)).toEqual(new Set(['chuka', 'infoOnly']));
    expect(page.scenes.size).toBe(0);
    expect(page.sceneTotal).toBe(0);
  });

  it('字幕のみ（in=captions）：番組情報だけで当たる番組は出ない', async () => {
    const page = await search({ q: 'ラーメン', in: 'captions' });
    expect(set(page)).toEqual(new Set(CAPTION_RAMEN));
  });

  it('語が空のときは字幕を探さない（条件だけの検索）', async () => {
    const page = await search({ channel: String(channelB), in: 'captions' });
    expect(page.total).toBeGreaterThan(0);
    expect(page.scenes.size).toBe(0);
  });

  it('複数の語：語ごとに別の字幕の行でよい。番組情報と字幕にまたがる組み合わせは当てない', async () => {
    const page = await search({ q: 'ラーメン 駅前', in: 'captions' });
    // splitは別の行、newsは同じ行
    expect(set(page)).toEqual(new Set(['split', 'news']));
    // 番組名「町中華めぐり」と字幕のみにある「人気」にまたがる組み合わせは当てない
    expect(keys(await search({ q: '町中華 人気' }))).toEqual([]);
    // 番組名と説明（番組情報の中）なら当たる
    expect(keys(await search({ q: '町中華 餃子' }))).toEqual(['chuka']);
  });

  it('全角・半角と大文字・小文字を越えて当たる', async () => {
    const page = await search({ q: 'ﾗｰﾒﾝ店', in: 'captions' });
    expect(keys(page)).toEqual(['news']);
  });

  it('場面：語のどれかを含む字幕文が、線の秒の順に出る。数は印に出す', async () => {
    const page = await search({ q: 'ラーメン', in: 'captions' });
    const chuka = page.scenes.get(id.chuka ?? 0);
    expect(chuka?.count).toBe(2);
    // DRが残っているので、DRの再生の原点（字幕の原点と同じ）で、字幕の時刻そのまま
    expect(chuka?.scenes.map((s) => s.lineSec)).toEqual([728, 1540]);
    expect(chuka?.scenes[0]?.ranges).toEqual([{ start: 4, end: 8 }]);
  });

  it('場面の位置：変換済みの再生の原点との差を直す（0.4秒）', async () => {
    const page = await search({ q: '次はスポーツ', in: 'captions' });
    // 1,100,000ms + (1,036,000 − 1,000,000) ÷ 90,000 = 1100.4秒
    expect(page.scenes.get(id.news ?? 0)?.scenes[0]?.lineSec).toBeCloseTo(1100.4, 3);
  });

  it('件数の行の場面の数は、結果の番組すべての場面の合計', async () => {
    // chuka 2、news、split、cmMixed（本編のみ）、cmOrigin（境目の手前のみ）、cmRetired、cmRejected が1つずつ
    expect((await search({ q: 'ラーメン', in: 'captions' })).sceneTotal).toBe(8);
    // 両方：番組情報のみで当たる番組（infoOnly）の字幕に語はないので同じ
    expect((await search({ q: 'ラーメン' })).sceneTotal).toBe(8);
  });

  it('番組情報で当たった番組も、字幕に語のどれかがあれば場面を出す（語が複数）', async () => {
    const page = await search({ q: '町中華 ラーメン' });
    // 「町中華」は番組名のみ。番組はすべての語が番組情報にあるので当たり、字幕の「ラーメン」の場面が付く
    expect(keys(page)).toEqual(['chuka']);
    expect(page.scenes.get(id.chuka ?? 0)?.count).toBe(2);
    expect(page.sceneTotal).toBe(2);
  });
});

describe('CMの区間の字幕', () => {
  it('CMの区間にだけ語がある番組は、字幕では当たらない（解析のない録画は外さない）', async () => {
    const page = await search({ q: 'ラーメン', in: 'captions' });
    expect(keys(page)).not.toContain('cmOnly');
    expect(keys(page)).not.toContain('cmOld');
    // 本編のセリフには当たる
    expect(keys(await search({ q: '本編のセリフ', in: 'captions' }))).toEqual(['cmOnly']);
    // 解析のない番組（news）は、語のある字幕をすべて探す
    expect(keys(await search({ q: '行列', in: 'captions' })).sort()).toEqual(['news', 'split']);
  });

  it('CMと本編の両方にある番組は、本編の場面のみが出る', async () => {
    const page = await search({ q: 'ラーメン', in: 'captions' });
    const mixed = page.scenes.get(id.cmMixed ?? 0);
    expect(mixed?.count).toBe(1);
    expect(mixed?.scenes.map((s) => s.text)).toEqual(['本編のラーメンの場面']);
  });

  it('CMの区間の原点が字幕の原点と違っても、同じ時刻で突き合わせる', async () => {
    const page = await search({ q: 'ラーメンの', in: 'captions' });
    expect(page.scenes.get(id.cmOrigin ?? 0)?.scenes.map((s) => s.text)).toEqual([
      'ラーメンの直前',
    ]);
  });

  it('局がロゴを使うのをやめた録画と、安全側の規則で使わないと決めた録画は、CMを外さない', async () => {
    const page = await search({ q: 'ラーメンのCM', in: 'captions' });
    expect(set(page)).toEqual(new Set(['cmRetired', 'cmRejected']));
  });

  it('使用中のロゴの解析がまだない録画は、古いロゴの結果でCMを外す', async () => {
    const page = await search({ q: 'ラーメンのCM', in: 'captions' });
    expect(keys(page)).not.toContain('cmOld');
  });
});

describe('絞り込みとページ送り', () => {
  it('チャンネル・日付・再生できるもののみで絞る（字幕で当たる番組も）', async () => {
    const byChannel = await search({ q: 'ラーメン', in: 'captions', channel: String(channelB) });
    expect(set(byChannel)).toEqual(new Set(['news', 'cmMixed']));
    expect(byChannel.sceneTotal).toBe(2);
    const byDate = await search({ q: 'ラーメン', in: 'captions', from: '2026-11-03' });
    expect(set(byDate)).toEqual(new Set(['chuka', 'news', 'split']));
    const playable = await search({ q: 'ラーメン', in: 'captions', playable: '1' });
    expect(playable.total).toBe(CAPTION_RAMEN.length);
  });

  it('ページ送り：20件ごと。場面は表示するページの番組のみ読み、件数の行は全体の数', async () => {
    for (let i = 0; i < 24; i += 1) {
      await addProgram({
        key: `page${i}`,
        channel: channelA,
        name: `ページ送り${i}`,
        start: `2026-09-${String(1 + i).padStart(2, '0')} 10:00`,
        lines: [
          [1_000 + i, '駅前のパン屋'],
          [2_000, '無関係'],
        ],
      });
    }
    const first = await search({ q: 'パン屋', in: 'captions' });
    expect(first.total).toBe(24);
    expect(first.items).toHaveLength(20);
    expect(first.pageCount).toBe(2);
    expect(first.scenes.size).toBe(20);
    expect(first.sceneTotal).toBe(24);
    const second = await search({ q: 'パン屋', in: 'captions', page: '2' });
    expect(second.items).toHaveLength(4);
    expect(second.scenes.size).toBe(4);
    expect(new Set([...keys(first), ...keys(second)]).size).toBe(24);
  });
});

/** 再生画面の「字幕から探す」のカード（docs/design/caption-search.md §7） */
describe('再生画面のカード', () => {
  it('語を含む字幕を線の秒の順に返す。語のどれか。大文字小文字・全角半角は同じ', async () => {
    const scenes = await loadProgramScenes(db, id.chuka ?? 0, ['ラーメン'], ['caption']);
    expect(scenes.map((s) => Math.round(s.lineSec))).toEqual([728, 1540]);
    expect(scenes[0]?.ranges.length).toBeGreaterThan(0);
    const either = await loadProgramScenes(db, id.chuka ?? 0, ['餃子', '醤油'], ['caption']);
    expect(either.map((s) => s.text)).toEqual([
      '餃子も人気です',
      '次は醤油ラーメンで有名なあの店へ',
    ]);
  });

  it('CMの区間の字幕は当たらない（検索と同じ決まり）', async () => {
    expect(await loadProgramScenes(db, id.cmOnly ?? 0, ['ラーメン'], ['caption'])).toEqual([]);
    const mixed = await loadProgramScenes(db, id.cmMixed ?? 0, ['ラーメン'], ['caption']);
    expect(mixed.map((s) => s.text)).toEqual(['本編のラーメンの場面']);
  });

  it('見つからない語・別の番組の字幕は含まない', async () => {
    expect(await loadProgramScenes(db, id.chuka ?? 0, ['存在しない語'], ['caption'])).toEqual([]);
    const news = await loadProgramScenes(db, id.news ?? 0, ['ラーメン'], ['caption']);
    expect(news).toHaveLength(1);
  });

  it('番組ぜんたいで200場面まで', async () => {
    await addProgram({
      key: 'many',
      channel: channelA,
      name: '長い番組',
      start: '2026-08-01 10:00',
      lines: Array.from({ length: 260 }, (_, i): [number, string] => [i * 1000, `鍋の話${i}`]),
    });
    const scenes = await loadProgramScenes(db, id.many ?? 0, ['鍋の話'], ['caption']);
    expect(scenes).toHaveLength(CARD_SCENES_LIMIT);
  });

  it('字幕のない番組（行が0・取り出せなかった・録画なし）ではカードを出さない', async () => {
    expect(await hasProgramCaptions(db, id.chuka ?? 0)).toBe(true);
    await addProgram({
      key: 'empty',
      channel: channelA,
      name: '字幕なし',
      start: '2026-08-02 10:00',
      lines: [],
    });
    expect(await hasProgramCaptions(db, id.empty ?? 0)).toBe(false);
    await addProgram({
      key: 'none',
      channel: channelA,
      name: '字幕なし2',
      start: '2026-08-03 10:00',
      lines: [[1, 'あ']],
    });
    await db
      .update(recordingCaptions)
      .set({ status: 'none' })
      .where(eq(recordingCaptions.recordingId, recordingOf.none ?? 0));
    expect(await hasProgramCaptions(db, id.none ?? 0)).toBe(false);
    expect(await hasProgramCaptions(db, 999)).toBe(false);
    expect(await loadProgramScenes(db, id.empty ?? 0, ['あ'], ['caption'])).toEqual([]);
  });
});

/** 音声の文字起こしの行（source = 'audio'。docs/design/transcript-search.md §4） */
async function addAudio(
  key: string,
  lines: [number, string][],
  over: { origin?: number | null; status?: 'queued' | 'done' | 'none' | 'failed' } = {},
): Promise<void> {
  const recordingId = recordingOf[key] ?? 0;
  await db.insert(recordingTranscripts).values({
    recordingId,
    status: over.status ?? 'done',
    methodVersion: 1,
    originPts: over.origin === undefined ? CAP_ORIGIN : over.origin,
    lineCount: lines.length,
  });
  if (lines.length > 0) {
    await db
      .insert(captionLines)
      .values(
        lines.map(([startMs, text]) => ({ recordingId, source: 'audio' as const, startMs, text })),
      );
  }
}

/** 字幕の行がない録画（addProgramはrecording_captionsの行を入れるので消す） */
async function addProgramWithoutCaptions(spec: Omit<Spec, 'lines'>): Promise<void> {
  await addProgram({ ...spec, lines: [] });
  await db
    .delete(recordingCaptions)
    .where(eq(recordingCaptions.recordingId, recordingOf[spec.key] ?? 0));
}

describe('音声の行', () => {
  beforeAll(async () => {
    // 字幕のない番組（字幕の行がない録画）
    await addProgramWithoutCaptions({
      key: 'audioOnly',
      channel: channelA,
      name: '字幕のない番組',
      start: '2026-11-25 20:00',
    });
    await addAudio('audioOnly', [
      [1_000, 'まずは音声のおでんから'],
      [5_000, 'おでんの出汁が決め手'],
    ]);
    // 字幕と音声の両方がある番組。字幕の原点は再生の原点より0.4秒あと、音声の原点は再生の原点と同じ
    await addProgram({
      key: 'mix',
      channel: channelB,
      name: '字幕も音声もある番組',
      start: '2026-11-24 20:00',
      lines: [
        [100_000, '字幕のおでん屋さん'],
        [500_000, '字幕のおでん二軒目'],
      ],
      playOrigin: 1_000_000,
    });
    await addAudio('mix', [[300_000, '音声のおでんの話']], { origin: 1_000_000 });
    // CMの区間（90〜150秒）。CMの原点は字幕の原点。音声の原点は0.1秒あと（区間の頭は、音声の時刻で89,900）
    await addProgram({
      key: 'audioCm',
      channel: channelA,
      name: '音声のCM番組',
      start: '2026-11-23 20:00',
      lines: [[89_950, '字幕のこんにゃく']],
    });
    await addAudio(
      'audioCm',
      [
        [89_950, '音声のこんにゃくの境目'],
        [89_850, '音声のこんにゃくの直前'],
        [200_000, '音声のこんにゃく本編'],
      ],
      { origin: CAP_ORIGIN + 9_000 },
    );
    await addCm('audioCm', channelA, [{ startMs: 90_000, endMs: 150_000 }]);
    // DRも残っている番組（再生画面の文字起こしの時刻を、再生する映像ごとに直す）
    await addProgram({
      key: 'audioDr',
      channel: channelC,
      name: 'DRのある番組',
      start: '2026-11-22 20:00',
      lines: [[1_000, '字幕のしらたき']],
      dr: true,
    });
    await addAudio('audioDr', [[10_000, 'DRのある番組の話']]);
  });

  it('再生画面に出す文字起こし：番組の音声の行を、再生する映像の線の秒で順に返す', async () => {
    // 音声の原点（1,036,000）は変換済みの再生の原点（1,000,000）より0.4秒あと
    expect(await loadProgramTranscript(db, id.audioOnly ?? 0, 'converted')).toEqual([
      { t: expect.closeTo(1.4, 3) as number, text: 'まずは音声のおでんから' },
      { t: expect.closeTo(5.4, 3) as number, text: 'おでんの出汁が決め手' },
    ]);
    // DRがない録画は、DRを望んでも変換済みで直す
    expect((await loadProgramTranscript(db, id.audioOnly ?? 0, 'broadcast'))[0]?.t).toBeCloseTo(
      1.4,
      3,
    );
    // DRが残っていれば、DRの再生の原点（音声の原点と同じ）で直す。字幕の行は入れない
    expect(await loadProgramTranscript(db, id.audioDr ?? 0, 'broadcast')).toEqual([
      { t: expect.closeTo(10, 3) as number, text: 'DRのある番組の話' },
    ]);
    expect((await loadProgramTranscript(db, id.audioDr ?? 0, 'converted'))[0]?.t).toBeCloseTo(
      10.4,
      3,
    );
    expect(await loadProgramTranscript(db, id.mix ?? 0, 'converted')).toEqual([
      { t: expect.closeTo(300, 3) as number, text: '音声のおでんの話' },
    ]);
    expect(await loadProgramTranscript(db, 999, 'broadcast')).toEqual([]);
  });

  it('字幕のない番組が、音声で見つかる。字幕のみ・番組情報のみでは見つからない', async () => {
    expect(set(await search({ q: 'おでん' }))).toEqual(new Set(['audioOnly', 'mix']));
    expect(set(await search({ q: 'おでん', in: 'audio' }))).toEqual(new Set(['audioOnly', 'mix']));
    expect(set(await search({ q: 'おでん', in: 'captions' }))).toEqual(new Set(['mix']));
    expect(keys(await search({ q: 'おでん', in: 'info' }))).toEqual([]);
    // 音声にしかない言葉は、字幕のみの検索に当たらない
    expect(keys(await search({ q: 'まずは音声のおでん', in: 'captions' }))).toEqual([]);
  });

  it('場面は字幕と音声を合わせて線の秒の順。出どころごとの数と、音声の場面の有無を返す', async () => {
    const page = await search({ q: 'おでん' });
    const mix = page.scenes.get(id.mix ?? 0);
    expect(mix?.scenes.map((s) => [s.source, Math.round(s.lineSec)])).toEqual([
      ['caption', 100],
      ['audio', 300],
      ['caption', 500],
    ]);
    expect(mix?.counts).toEqual({ caption: 2, audio: 1, telop: 0 });
    expect(mix?.count).toBe(3);
    expect(page.scenes.get(id.audioOnly ?? 0)?.counts).toEqual({ caption: 0, audio: 2, telop: 0 });
    // 件数の行：mix 3 + audioOnly 2
    expect(page.sceneTotal).toBe(5);
    expect(page.hasAudioScenes).toBe(true);

    const captionsOnly = await search({ q: 'おでん', in: 'captions' });
    expect(captionsOnly.hasAudioScenes).toBe(false);
    expect(captionsOnly.scenes.get(id.mix ?? 0)?.counts).toEqual({
      caption: 2,
      audio: 0,
      telop: 0,
    });
    expect(captionsOnly.sceneTotal).toBe(2);
  });

  it('場面の位置は出どころごとの原点で直す（音声の原点は字幕と別）', async () => {
    const audio = await search({ q: '音声のおでんの話', in: 'audio' });
    // 音声の原点は再生の原点と同じ：差なし
    expect(audio.scenes.get(id.mix ?? 0)?.scenes[0]?.lineSec).toBeCloseTo(300, 3);
    // 字幕の原点（1,036,000）は再生の原点より0.4秒あと
    const caption = await search({ q: '字幕のおでん屋', in: 'captions' });
    expect(caption.scenes.get(id.mix ?? 0)?.scenes[0]?.lineSec).toBeCloseTo(100.4, 3);
  });

  it('CMの区間は音声の行にも効く。区間は出どころごとの原点で直す', async () => {
    const page = await search({ q: 'こんにゃく' });
    // 字幕の89,950は区間の外（字幕の原点では区間の頭が90,000）、音声の89,950は中（音声の原点では89,900）
    const scenes = page.scenes.get(id.audioCm ?? 0);
    expect(scenes?.scenes.map((s) => s.text).sort()).toEqual(
      ['字幕のこんにゃく', '音声のこんにゃくの直前', '音声のこんにゃく本編'].sort(),
    );
    expect(scenes?.counts).toEqual({ caption: 1, audio: 2, telop: 0 });
  });

  it('再生画面のカード：字幕と音声を合わせて返し、字幕のみにもできる', async () => {
    const both = await loadProgramScenes(db, id.mix ?? 0, ['おでん'], ['caption', 'audio']);
    expect(both.map((s) => s.source)).toEqual(['caption', 'audio', 'caption']);
    const captionsOnly = await loadProgramScenes(db, id.mix ?? 0, ['おでん'], ['caption']);
    expect(captionsOnly.map((s) => s.source)).toEqual(['caption', 'caption']);
    expect(await loadProgramScenes(db, id.audioOnly ?? 0, ['おでん'], ['caption'])).toEqual([]);
    expect(
      await loadProgramScenes(db, id.audioOnly ?? 0, ['おでん'], ['caption', 'audio']),
    ).toHaveLength(2);
  });
});

/** 再生画面のカードの出し方 */
describe('カードの出し分け', () => {
  const card = (key: string, audioAvailable = true) =>
    loadSceneCardState(db, id[key] ?? 0, audioAvailable);
  /** 字幕のない録画で、読める実体（保存先つきの変換済み）がある */
  const bare = async (key: string, name: string, start: string) => {
    await addProgramWithoutCaptions({ key, channel: channelA, name, start });
    const [storage] = await db
      .insert(storages)
      .values({ name: `archive-${key}`, kind: 'archive', path: `/srv/mirune/archive/${key}` })
      .returning({ id: storages.id });
    await db
      .update(programMedia)
      .set({ storageId: storage?.id ?? 0 })
      .where(eq(programMedia.recordingId, recordingOf[key] ?? 0));
  };

  it('字幕と音声の両方・音声のみ・字幕のみ', async () => {
    expect(await card('mix')).toEqual({
      kind: 'search',
      captions: true,
      audio: true,
      telop: false,
    });
    expect(await card('audioOnly')).toEqual({
      kind: 'search',
      captions: false,
      audio: true,
      telop: false,
    });
    expect(await card('chuka')).toEqual({
      kind: 'search',
      captions: true,
      audio: false,
      telop: false,
    });
  });

  it('文字起こしを追加していない環境では、音声を数えない', async () => {
    expect(await card('mix', false)).toEqual({
      kind: 'search',
      captions: true,
      audio: false,
      telop: false,
    });
    expect(await card('audioOnly', false)).toEqual({ kind: 'none' });
  });

  it('字幕がなく文字起こし待ち（待ち、または対象で未着手）はカードで待ちを伝える', async () => {
    await bare('waitNew', '未着手', '2026-11-22 20:00');
    expect(await card('waitNew')).toEqual({ kind: 'waiting' });
    await bare('waitQueued', '待ち', '2026-11-21 20:00');
    await addAudio('waitQueued', [], { status: 'queued', origin: null });
    expect(await card('waitQueued')).toEqual({ kind: 'waiting' });
    // 文字起こしを追加していなければ待ちも出さない
    expect(await card('waitNew', false)).toEqual({ kind: 'none' });
  });

  it('字幕があり音声が待ちの番組は、待ちを出さない', async () => {
    await addProgram({
      key: 'capQueued',
      channel: channelA,
      name: '字幕あり音声待ち',
      start: '2026-11-20 20:00',
      lines: [[1_000, '字幕のみ']],
    });
    await addAudio('capQueued', [], { status: 'queued', origin: null });
    expect(await card('capQueued')).toEqual({
      kind: 'search',
      captions: true,
      audio: false,
      telop: false,
    });
  });

  it('字幕も音声もない番組（音声なし・失敗・読める映像がない・設定がオフ）はカードを出さない', async () => {
    await bare('doneNone', '音声なし', '2026-11-19 20:00');
    await addAudio('doneNone', [], { status: 'none', origin: null });
    expect(await card('doneNone')).toEqual({ kind: 'none' });
    await bare('failed', '失敗', '2026-11-18 20:00');
    await addAudio('failed', [], { status: 'failed', origin: null });
    expect(await card('failed')).toEqual({ kind: 'none' });
    // 読めるファイルがない録画（全録のリングだけにあるDR）
    await bare('ringOnly', 'リングのみ', '2026-11-17 20:00');
    await db
      .update(programMedia)
      .set({ deletedAt: new Date() })
      .where(eq(programMedia.recordingId, recordingOf.ringOnly ?? 0));
    expect(await card('ringOnly')).toEqual({ kind: 'none' });
    // 番組がない
    expect(await loadSceneCardState(db, 999, true)).toEqual({ kind: 'none' });
    // 設定がオフ
    await writeSetting(db, 'transcripts.enabled', false);
    expect(await card('waitNew')).toEqual({ kind: 'none' });
    await writeSetting(db, 'transcripts.enabled', true);
  });
});

/** テロップの行（source = 'telop'。docs/design/transcript-search.md §8.5） */
async function addTelop(
  key: string,
  lines: [number, string][],
  over: { origin?: number | null; status?: 'queued' | 'done' } = {},
): Promise<void> {
  const recordingId = recordingOf[key] ?? 0;
  await db.insert(recordingTelops).values({
    recordingId,
    status: over.status ?? 'done',
    methodVersion: 1,
    originPts: over.origin === undefined ? CAP_ORIGIN : over.origin,
    lineCount: lines.length,
  });
  if (lines.length > 0) {
    await db
      .insert(captionLines)
      .values(
        lines.map(([startMs, text]) => ({ recordingId, source: 'telop' as const, startMs, text })),
      );
  }
}

describe('テロップの行', () => {
  beforeAll(async () => {
    await addProgramWithoutCaptions({
      key: 'telopOnly',
      channel: channelA,
      name: 'テロップだけの番組',
      start: '2026-11-16 20:00',
    });
    await addTelop('telopOnly', [
      [20_000, '行列必至！ 絶品ちくわぶ'],
      [60_000, 'ちくわぶの名店'],
    ]);
    // 字幕・音声・テロップが同じ番組。テロップの原点は再生の原点と同じ（字幕は0.4秒あと）
    await addProgram({
      key: 'allThree',
      channel: channelB,
      name: '三つとも',
      start: '2026-11-15 20:00',
      lines: [[100_000, '字幕のしらたき']],
      playOrigin: 1_000_000,
    });
    await addAudio('allThree', [[200_000, '音声のしらたき']], { origin: 1_000_000 });
    await addTelop('allThree', [[150_000, 'テロップのしらたき']], { origin: 1_000_000 });
    // CMの区間（90〜150秒）。CMの原点は字幕の原点、テロップの原点は0.1秒あと（区間の頭は、テロップの時刻で89,900）
    await addProgram({
      key: 'telopCm',
      channel: channelA,
      name: 'テロップのCM番組',
      start: '2026-11-14 20:00',
      lines: [[1_000, '字幕のはんぺん']],
    });
    await addTelop(
      'telopCm',
      [
        [89_950, 'テロップのはんぺん境目'],
        [89_850, 'テロップのはんぺん直前'],
        [200_000, 'テロップのはんぺん本編'],
      ],
      { origin: CAP_ORIGIN + 9_000 },
    );
    await addCm('telopCm', channelA, [{ startMs: 90_000, endMs: 150_000 }]);
  });

  it('テロップだけの番組が見つかる。in=で外せる', async () => {
    expect(set(await search({ q: 'ちくわぶ' }))).toEqual(new Set(['telopOnly']));
    expect(set(await search({ q: 'ちくわぶ', in: 'telop' }))).toEqual(new Set(['telopOnly']));
    expect(keys(await search({ q: 'ちくわぶ', in: ['captions', 'audio'] }))).toEqual([]);
  });

  it('場面は出どころを混ぜて時刻の順。出どころごとの数とテロップの有無を返す', async () => {
    const page = await search({ q: 'しらたき' });
    const scenes = page.scenes.get(id.allThree ?? 0);
    expect(scenes?.scenes.map((s) => [s.source, Math.round(s.lineSec)])).toEqual([
      ['caption', 100],
      ['telop', 150],
      ['audio', 200],
    ]);
    expect(scenes?.counts).toEqual({ caption: 1, audio: 1, telop: 1 });
    expect(page.hasTelopScenes).toBe(true);
    expect(page.hasAudioScenes).toBe(true);
    const telopOnly = await search({ q: 'しらたき', in: 'telop' });
    expect(telopOnly.hasAudioScenes).toBe(false);
    expect(telopOnly.hasTelopScenes).toBe(true);
    const noTelop = await search({ q: 'しらたき', in: ['captions', 'audio'] });
    expect(noTelop.hasTelopScenes).toBe(false);
  });

  it('場面の位置は、テロップの原点で直す', async () => {
    const page = await search({ q: 'テロップのしらたき', in: 'telop' });
    expect(page.scenes.get(id.allThree ?? 0)?.scenes[0]?.lineSec).toBeCloseTo(150, 3);
  });

  it('CMの区間のテロップは、テロップの原点で区間を直して外す', async () => {
    const page = await search({ q: 'はんぺん', in: 'telop' });
    const scenes = page.scenes.get(id.telopCm ?? 0);
    expect(scenes?.scenes.map((s) => s.text).sort()).toEqual(
      ['テロップのはんぺん直前', 'テロップのはんぺん本編'].sort(),
    );
    expect(scenes?.counts).toEqual({ caption: 0, audio: 0, telop: 2 });
  });

  it('再生画面のカード：テロップの場面を返し、カードは「探せる」になる', async () => {
    const hits = await loadProgramScenes(
      db,
      id.allThree ?? 0,
      ['しらたき'],
      ['caption', 'audio', 'telop'],
    );
    expect(hits.map((h) => h.source)).toEqual(['caption', 'telop', 'audio']);
    expect(await loadSceneCardState(db, id.telopOnly ?? 0, true)).toEqual({
      kind: 'search',
      captions: false,
      audio: false,
      telop: true,
    });
    // 文字起こしを追加していない環境では、テロップも数えない
    expect(await loadSceneCardState(db, id.telopOnly ?? 0, false)).toEqual({ kind: 'none' });
  });

  it('テロップの行のみ、小さいかなと大きいかなを同じとみなす（字幕・音声は別。強調の範囲もずれない）', async () => {
    // テロップ（OCR）は小さい字を大きい字で読み誤る。字幕・音声は字が正しいので、同じとみなすと関係ない当たりが増える
    await addProgram({
      key: 'kanaFold',
      channel: channelA,
      name: '小さいかなの番組',
      start: '2026-11-13 20:00',
      lines: [[1_000, '字幕のかって勝手']],
    });
    await addAudio('kanaFold', [[2_000, '音声のかって勝手']], { origin: 1_000_000 });
    await addTelop('kanaFold', [
      [3_000, '限定グツズ販売'],
      [4_000, 'いつぱい食べよう'],
      [5_000, 'ヨツトハーバー'],
    ]);
    const only = async (q: string, place: string) => keys(await search({ q, in: place }));

    // テロップ：「グッズ」「いっぱい」で、読み誤った「グツズ」「いつぱい」に当たる（逆向きも）
    expect(await only('グッズ', 'telop')).toEqual(['kanaFold']);
    expect(await only('グツズ', 'telop')).toEqual(['kanaFold']);
    expect(await only('いっぱい', 'telop')).toEqual(['kanaFold']);
    expect(await only('ヨット', 'telop')).toEqual(['kanaFold']);
    // 字幕・音声：小さいかなは別の字。「かつて」は「かって」に当たらない
    expect(await only('かつて', 'captions')).toEqual([]);
    expect(await only('かつて', 'audio')).toEqual([]);
    expect(await only('かって', 'captions')).toEqual(['kanaFold']);
    expect(await only('かって', 'audio')).toEqual(['kanaFold']);
    // すべて（出どころごとの条件を合わせる）：字幕・音声の「かつて」は当たらず、テロップの「グッズ」は当たる
    expect(keys(await search({ q: 'かつて' }))).not.toContain('kanaFold');
    const all = await search({ q: 'グッズ' });
    expect(keys(all)).toContain('kanaFold');
    const scenes = all.scenes.get(id.kanaFold ?? 0)?.scenes ?? [];
    expect(scenes.map((s) => [s.source, s.text])).toEqual([['telop', '限定グツズ販売']]);
    // 強調は元の文字の位置（「限定」の次の3文字）
    expect(scenes[0]?.ranges).toEqual([{ start: 2, end: 5 }]);
    // 複数の語：語ごとに出どころの決まりで比べる
    expect(keys(await search({ q: 'グッズ いっぱい', in: 'telop' }))).toEqual(['kanaFold']);
    expect(keys(await search({ q: 'グッズ かつて' }))).not.toContain('kanaFold');

    // 再生画面のカードも同じ
    const card = async (term: string) =>
      (await loadProgramScenes(db, id.kanaFold ?? 0, [term], ['caption', 'audio', 'telop']))
        .map((h) => h.source)
        .sort();
    expect(await card('グッズ')).toEqual(['telop']);
    expect(await card('かつて')).toEqual([]);
    expect(await card('かって')).toEqual(['audio', 'caption']);
  });

  it('「テロップ」を出す条件：追加していない環境では出さない。オンか、行があれば出す', async () => {
    expect(await telopSearchAvailable(db, false)).toBe(false);
    // 行がある（オフでも読み取り済みは探せる）
    await writeSetting(db, 'telops.enabled', false);
    expect(await telopSearchAvailable(db, true)).toBe(true);
    await writeSetting(db, 'telops.enabled', true);
    expect(await telopSearchAvailable(db, true)).toBe(true);
  });
});
