import { fileURLToPath } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  keepOwners,
  keeps,
  programMedia,
  programs,
  runMigrations,
  storages,
  users,
} from '@mirune/shared/db';
import { getGuideProgram, guideBounds, listGuideChannels, listGuideDay } from './guide';
import { buildGuideColumns } from './guide-view';
import { dayEnd, dayStart } from './guide-time';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';

/* 本物のPostgres（testcontainers）で、番組表の問い合わせを確かめる */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
/** 発行されたSQLの数（問い合わせが番組の数だけ増えていないことの確認に使う） */
const issued: string[] = [];

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, {
    max: 4,
    logger: {
      logQuery: (query) => {
        issued.push(query);
      },
    },
  });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

const jst = (text: string): Date => new Date(`${text}:00+09:00`);

let storageId: number;
let userId: number;
const chId: Record<string, number> = {};
let recordSeq = 1;

async function addChannel(
  key: string,
  serviceId: number,
  type: 'GR' | 'BS' | 'CS',
  sortOrder: number,
  timeshift = true,
  name = key,
  remoteKey: number | null = null,
): Promise<void> {
  const networkId = type === 'GR' ? 32736 : 4;
  const [row] = await db
    .insert(channels)
    .values({
      networkId,
      serviceId,
      mirakcServiceId: networkId * 100000 + serviceId,
      name,
      type,
      channel: `c${serviceId}`,
      transportGroup: `${type}-${serviceId}`,
      remoteControlKeyId: remoteKey,
      sortOrder,
      timeshiftEnabled: timeshift,
    })
    .returning({ id: channels.id });
  if (row === undefined) throw new Error('局を作れなかった');
  chId[key] = row.id;
}

let programSeq = 1;
async function addProgram(
  channel: string,
  start: string,
  end: string,
  over: Partial<typeof programs.$inferInsert> = {},
): Promise<number> {
  const id = 900_000_000_000 + programSeq++;
  const startAt = jst(start);
  const endAt = jst(end);
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId: chId[channel] ?? 0,
      eventId: id % 65536,
      startAt,
      endAt,
      durationMs: endAt.getTime() - startAt.getTime(),
      name: `${channel} ${start}`,
      ...over,
    });
  return id;
}

async function addMedia(
  programId: number,
  kind: 'broadcast' | 'converted',
  status: (typeof programMedia.$inferInsert)['status'],
  over: Partial<typeof programMedia.$inferInsert> = {},
): Promise<number> {
  const seq = recordSeq++;
  const [row] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId,
        kind,
        status,
        storageId,
        path:
          kind === 'converted' && status === 'ready' ? `/srv/mirune/archive/${programId}.ts` : null,
        mirakcRecorder: 'ch_guide',
        mirakcRecordId: seq,
        recordedFrom: new Date(Date.UTC(2026, 10, 1) + seq * 1000),
        ...over,
      }),
    )
    .returning({ id: programMedia.id });
  if (row === undefined) throw new Error('実体を作れなかった');
  return row.id;
}

beforeEach(() => {
  issued.length = 0;
});

describe('番組表の問い合わせ', () => {
  const day = '2026-11-06';
  const from = dayStart(day); // 11/6 5:00
  const to = dayEnd(day); // 11/7 5:00
  // 添字の型を決まった名前に絞って、取り出した値がundefinedになる型にならないようにする
  const ids = {} as Record<
    | 'beforeWindow'
    | 'crossIn'
    | 'main'
    | 'late'
    | 'afterWindow'
    | 'longAgo'
    | 'bMissing'
    | 'bSplit'
    | 'bExpired'
    | 'dEpg'
    | 'e2Epg'
    | 'bs',
    number
  >;
  const mediaIds = {} as Record<'mainReady' | 'splitLater' | 'splitEarlier', number>;

  beforeAll(async () => {
    const [storage] = await db
      .insert(storages)
      .values({ name: 'archive', kind: 'archive', path: '/srv/mirune/archive' })
      .returning({ id: storages.id });
    const [user] = await db
      .insert(users)
      .values({ login: 'tomo@example.com', displayName: 'Tomo' })
      .returning({ id: users.id });
    if (storage === undefined || user === undefined) throw new Error('準備に失敗した');
    storageId = storage.id;
    userId = user.id;

    // 並び順（sortOrder）はA、Bの順。番組情報のないCは列にならない。BSは別の種別
    await addChannel('局B', 1056, 'GR', 2, true, '局B', 5);
    await addChannel('局A', 1040, 'GR', 1, true, '局A', 4);
    await addChannel('局C', 1072, 'GR', 3, true, '局C', 6);
    await addChannel('BS局', 141, 'BS', 4);
    // 全録していない局：番組情報だけがある局（局D）と、番組情報もない局（局E）。局Aと同じ名前の別の局（局A2）
    await addChannel('局D', 1088, 'GR', 5, false, '局D', 7);
    await addChannel('局E', 1096, 'GR', 6, false, '局E', 8);
    // 局Aのサブチャンネル（番号042。番組情報なし）と、局Eのサブチャンネル（番号082。主チャンネルの局Eは
    // 番組情報がなく、局E2だけにある。違う番組があるので出る）
    await addChannel('局A2', 1041, 'GR', 7, false, '局A', 4);
    await addChannel('局E2', 1097, 'GR', 8, false, '局E', 8);

    // 局A：枠の外・内・またぎを並べる
    ids.beforeWindow = await addProgram('局A', '2026-11-06T03:00', '2026-11-06T05:00'); // 終わりがちょうど日の始まり：出ない
    ids.crossIn = await addProgram('局A', '2026-11-06T04:00', '2026-11-06T06:00'); // 日の始まりをまたぐ：出る
    ids.main = await addProgram('局A', '2026-11-06T21:00', '2026-11-06T22:00', {
      description: '説明',
      genres: [{ lv1: 3, lv2: 0 }],
    });
    ids.late = await addProgram('局A', '2026-11-07T03:00', '2026-11-07T06:00'); // 日の終わりをまたぐ：出る
    ids.afterWindow = await addProgram('局A', '2026-11-07T05:00', '2026-11-07T06:00'); // 始まりがちょうど日の終わり：出ない
    ids.longAgo = await addProgram('局A', '2026-11-01T10:00', '2026-11-01T11:00'); // 別の日
    // 局B
    ids.bMissing = await addProgram('局B', '2026-11-06T10:00', '2026-11-06T11:00'); // 録っていない
    ids.bSplit = await addProgram('局B', '2026-11-06T20:00', '2026-11-06T21:00'); // 録画が分かれて変換版が2つ
    ids.bExpired = await addProgram('局B', '2026-11-06T22:00', '2026-11-06T23:00'); // 削除された
    // 全録していない局の番組情報（録画なし）
    ids.dEpg = await addProgram('局D', '2026-11-06T21:00', '2026-11-06T22:00');
    ids.e2Epg = await addProgram('局E2', '2026-11-06T21:00', '2026-11-06T22:00');
    // BS
    ids.bs = await addProgram('BS局', '2026-11-06T21:00', '2026-11-06T22:00');

    // 局Aのmain：放送画質と変換済み、保存あり
    await addMedia(ids.main, 'broadcast', 'available');
    mediaIds.mainReady = await addMedia(ids.main, 'converted', 'ready');
    await db.insert(keeps).values({ programId: ids.main });
    await db.insert(keepOwners).values({ programId: ids.main, userId });
    // 局B：変換版が2つ（古い録画開始が先に並ぶ）
    mediaIds.splitLater = await addMedia(ids.bSplit, 'converted', 'queued', {
      recordedFrom: jst('2026-11-06T20:30'),
    });
    mediaIds.splitEarlier = await addMedia(ids.bSplit, 'converted', 'ready', {
      recordedFrom: jst('2026-11-06T20:00'),
    });
    await addMedia(ids.bExpired, 'converted', 'expired', { deletedAt: new Date() });
    await addMedia(ids.bExpired, 'broadcast', 'overwritten');
    // 別の日の放送画質（範囲の始まりの確認用）
    await addMedia(ids.longAgo, 'broadcast', 'available');
  });

  it('全録の局だけ：全録している局を、番組情報の有無に関わらず、局の並び（sortOrder）で返す', async () => {
    const list = await listGuideChannels(db, 'timeshift');
    // 番組情報のない局Cも列になる。全録していない局（D・E・A2）は出ない
    expect(list.map((c) => [c.name, c.type, c.timeshift])).toEqual([
      ['局A', 'GR', true],
      ['局B', 'GR', true],
      ['局C', 'GR', true],
      ['BS局', 'BS', true],
    ]);
  });

  it('登録されている全部の局：全録していない局も並べる。同じ名前の別の局は別の列のまま', async () => {
    const list = await listGuideChannels(db, 'all');
    expect(list.map((c) => [c.id, c.name])).toEqual([
      [chId['局A'], '局A'],
      [chId['局B'], '局B'],
      [chId['局C'], '局C'],
      [chId['BS局'], 'BS局'],
      [chId['局D'], '局D'],
      [chId['局E'], '局E'],
      [chId['局A2'], '局A'],
      [chId['局E2'], '局E'],
    ]);
    // 地デジは3桁の番号（リモコンのキー × 10＋service_idの下位3ビット ＋1）。BS・キーなしはnull
    expect(list.map((c) => [c.number, c.isSub])).toEqual([
      ['041', false],
      ['051', false],
      ['061', false],
      [null, false],
      ['071', false],
      ['081', false],
      ['042', true],
      ['082', true],
    ]);
    expect(list.filter((c) => c.name === '局A').map((c) => c.timeshift)).toEqual([true, false]);
  });

  it('残した番組の持ち主：自分が残していればkeptMine、ほかの人が残していればその名前、共通ならkeptCommon', async () => {
    const day = (viewer: number | null) =>
      listGuideDay(db, { type: 'GR', from, to, scope: 'all' }, viewer);
    const main = async (viewer: number | null) =>
      (await day(viewer)).find((p) => p.id === ids.main);
    expect(await main(userId)).toMatchObject({
      kept: true,
      keptMine: true,
      keptCommon: false,
      keptOthers: [],
    });
    // ほかの人の目には、残していない番組。名前を添える（自動削除されない理由）
    const [other] = await db
      .insert(users)
      .values({ login: 'viewer:other', displayName: 'ほか', sortOrder: 9 })
      .returning();
    try {
      expect(await main(other?.id ?? 0)).toMatchObject({
        kept: false,
        keptMine: false,
        keptOthers: ['Tomo'],
        broadcastCopy: null,
      });
      await db.insert(keepOwners).values({ programId: ids.main, userId: null });
      expect(await main(other?.id ?? 0)).toMatchObject({ kept: true, keptCommon: true });
      expect(await getGuideProgram(db, ids.main, other?.id ?? 0)).toMatchObject({
        keptCommon: true,
        keptOthers: ['Tomo'],
      });
    } finally {
      await db.delete(keepOwners).where(sql`${keepOwners.userId} is null`);
      await db.delete(users).where(eq(users.id, other?.id ?? 0));
    }
  });

  it('1日分も、全録の局だけのときは全録していない局の番組情報を含めない', async () => {
    const only = await listGuideDay(db, { type: 'GR', from, to, scope: 'timeshift' });
    expect(only.map((p) => p.id)).not.toContain(ids.dEpg);
    const all = await listGuideDay(db, { type: 'GR', from, to, scope: 'all' });
    expect(all.find((p) => p.id === ids.dEpg)).toMatchObject({ media: [], kept: false });
  });

  it('1日分は、日にかかる番組だけを種別ごとに、局・開始の順で返す', async () => {
    const list = await listGuideDay(db, { type: 'GR', from, to, scope: 'all' }, userId);
    const a = list.filter((p) => p.channelId === chId['局A']);
    expect(a.map((p) => p.id)).toEqual([ids.crossIn, ids.main, ids.late]);
    expect(list.map((p) => p.id)).not.toContain(ids.beforeWindow);
    expect(list.map((p) => p.id)).not.toContain(ids.afterWindow);
    expect(list.map((p) => p.id)).not.toContain(ids.longAgo);
    expect(list.map((p) => p.id)).not.toContain(ids.bs);
    // 局の順はchannel_idの順（表の列の順は呼び出し側が局の並びで決める）
    const bs = await listGuideDay(db, { type: 'BS', from, to, scope: 'all' });
    expect(bs.map((p) => p.id)).toEqual([ids.bs]);
  });

  it('種別が「全種類」なら、地デジ・BSの番組をまとめて返す', async () => {
    const list = await listGuideDay(db, { type: 'all', from, to, scope: 'all' });
    expect(list.map((p) => p.id)).toContain(ids.main);
    expect(list.map((p) => p.id)).toContain(ids.bs);
  });

  it('保存の有無と持ち主、番組の実体（変換版・放送画質）を一緒に返す', async () => {
    const list = await listGuideDay(db, { type: 'GR', from, to, scope: 'all' }, userId);
    const main = list.find((p) => p.id === ids.main);
    expect(main).toMatchObject({ kept: true, keptMine: true, description: '説明' });
    expect(main?.media.map((m) => [m.kind, m.status, m.deleted, m.hasPath])).toEqual([
      ['broadcast', 'available', false, false],
      ['converted', 'ready', false, true],
    ]);
    const missing = list.find((p) => p.id === ids.bMissing);
    expect(missing).toMatchObject({ kept: false, keptOthers: [], media: [] });
  });

  it('変換版が複数ある番組は、録画の開始が早い順に並べて1行で返す', async () => {
    const list = await listGuideDay(db, { type: 'GR', from, to, scope: 'all' });
    const rows = list.filter((p) => p.id === ids.bSplit);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.media.map((m) => m.id)).toEqual([mediaIds.splitEarlier, mediaIds.splitLater]);
  });

  it('削除済みの実体はdeletedとして返す', async () => {
    const list = await listGuideDay(db, { type: 'GR', from, to, scope: 'all' });
    const expired = list.find((p) => p.id === ids.bExpired);
    expect(expired?.media.map((m) => [m.kind, m.status, m.deleted])).toEqual(
      expect.arrayContaining([
        ['converted', 'expired', true],
        ['broadcast', 'overwritten', false],
      ]),
    );
  });

  it('1日分の取得は、番組の数に関わらずSQL 2回（番組と、残している番組の持ち主）', async () => {
    const before = issued.length;
    const list = await listGuideDay(db, { type: 'GR', from, to, scope: 'all' }, userId);
    expect(list.length).toBeGreaterThanOrEqual(6);
    expect(issued.length - before).toBe(2);
  });

  it('日の範囲の端：録画が残っている（消えていない実体のある）いちばん古い番組と、いちばん新しい番組。全録していない局の録画は端にしない', async () => {
    const reserved = await addProgram('局D', '2026-09-01T10:00', '2026-09-01T11:00');
    await addMedia(reserved, 'broadcast', 'available');
    const bounds = await guideBounds(db);
    // 局A longAgoの放送画質（残っている）が最も古い。削除済みの変換版・上書きされた放送画質は数えない
    expect(bounds.earliestRecordedStart?.toISOString()).toBe(jst('2026-11-01T10:00').toISOString());
    expect(bounds.latestProgramStart?.toISOString()).toBe(jst('2026-11-07T05:00').toISOString());
  });

  it('列にして状態まで決めると、画面に出す形になる（変換済み・変換待ちと変換済みの混在・録っていない・消えた）', async () => {
    const list = await listGuideDay(db, { type: 'GR', from, to, scope: 'all' }, userId);
    const channelList = await listGuideChannels(db, 'all');
    const columns = buildGuideColumns({
      channels: channelList,
      programs: list,
      type: 'GR',
      day,
      now: jst('2026-11-08T12:00'),
    });
    // 全部の局：番組情報のない主チャンネル（C・E）も空の列で残る。同じ名前の局は、番号（丸い印）で見分ける。
    // 主チャンネルと違う番組がないサブチャンネル（Aの042）は出さない。違う番組があるEの082は出す
    expect(columns.map((c) => [c.label, c.number, c.cells.length > 0])).toEqual([
      ['局A', '041', true],
      ['局B', '051', true],
      ['局C', '061', false],
      ['局D', '071', true],
      ['局E', '081', false],
      ['局E', '082', true],
    ]);
    const byId = new Map(columns.flatMap((c) => c.cells).map((cell) => [cell.programId, cell]));
    expect(byId.get(ids.main)?.state.status).toEqual({
      kind: 'converted',
      mediaId: mediaIds.mainReady,
    });
    expect(byId.get(ids.bSplit)?.state.status).toEqual({
      kind: 'converted',
      mediaId: mediaIds.splitEarlier,
    });
    expect(byId.get(ids.bMissing)?.state.status).toEqual({ kind: 'missing', reason: 'none' });
    expect(byId.get(ids.bExpired)?.state.status).toEqual({ kind: 'missing', reason: 'gone' });
    // 全録していない局の番組は、録っていない番組と同じ（薄く出す）
    expect(byId.get(ids.dEpg)?.state).toMatchObject({
      status: { kind: 'missing', reason: 'none' },
      dim: true,
    });
    expect(byId.get(ids.main)?.kept).toBe(true);
  });
});

describe('番組が何もないとき', () => {
  it('局も範囲の端も空で返す（別の空のデータベース）', async () => {
    const other = await startTestPostgres();
    const otherHandle = createDb(other.url, { max: 2 });
    try {
      await runMigrations(otherHandle.db, migrationsFolder);
      expect(await listGuideChannels(otherHandle.db, 'all')).toEqual([]);
      expect(await listGuideChannels(otherHandle.db, 'timeshift')).toEqual([]);
      expect(await guideBounds(otherHandle.db)).toEqual({
        earliestRecordedStart: null,
        latestProgramStart: null,
      });
      expect(
        await listGuideDay(otherHandle.db, {
          type: 'GR',
          from: dayStart('2026-11-06'),
          to: dayEnd('2026-11-06'),
          scope: 'all',
        }),
      ).toEqual([]);
    } finally {
      await otherHandle.close();
      await other.stop();
    }
  }, 120_000);
});
