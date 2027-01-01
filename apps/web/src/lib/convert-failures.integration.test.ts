import { fileURLToPath } from 'node:url';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  jobs,
  programMedia,
  programs,
  runMigrations,
  seed,
  storages,
  users,
} from '@mirune/shared/db';
import { dismissStatusAlerts, loadHomeStatus, loadViewerStatus } from './home';
import { listConvertFailures, parseMediaId, retryConvert } from './convert-failures';
import { summarizeHomeStatus } from './home-messages';
import { loadRecordingStatus } from './status';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';

/* 変換に失敗した番組：DR（放送画質）が残っているもののみ数え、一覧に出し、やり直せる（本物のPostgres） */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let channelId: number;
let storageId: number;
const start = Date.parse('2026-11-02T12:00:00Z');
const RECORDER = 'ch_3273601072';

type BroadcastStatus = 'recording' | 'available' | 'overwritten' | 'copied' | 'detached';

/** 変換の行（status）と、同じ記録の放送画質の行（broadcast。nullなら行がない）を作る */
async function add(
  id: number,
  status: 'failed' | 'queued' | 'ready' | 'encoding',
  broadcast: BroadcastStatus | null,
  over: {
    deletedBroadcast?: boolean;
    error?: string;
    /** 変換の代わりにDRを残す印と、コピーの状態 */
    fallback?: { storeCopy: 'pending' | 'copying' | 'failed' | null };
  } = {},
): Promise<number> {
  await db
    .insert(programs)
    .overridingSystemValue()
    .values({
      id,
      mirakcProgramId: id,
      channelId,
      eventId: id % 65536,
      startAt: new Date(start + id * 1000),
      endAt: new Date(start + id * 1000 + 30 * 60_000),
      durationMs: 30 * 60_000,
      name: `失敗の番組${id}`,
    });
  const record = { mirakcRecorder: RECORDER, mirakcRecordId: id, recordedFrom: new Date(start) };
  const [media] = await db
    .insert(programMedia)
    .values(
      await withRecording(db, {
        programId: id,
        kind: 'converted',
        status,
        quality: 'standard',
        storageId,
        ...record,
      }),
    )
    .returning({ id: programMedia.id });
  if (media === undefined) throw new Error('変換の行を作れなかった');
  if (broadcast !== null) {
    await db.insert(programMedia).values(
      await withRecording(db, {
        programId: id,
        kind: 'broadcast',
        status: broadcast,
        deletedAt: over.deletedBroadcast === true ? new Date() : null,
        estimatedOverwriteAt: new Date(start - 86_400_000),
        ...(over.fallback === undefined
          ? {}
          : { fallbackCopyAt: new Date(), storeCopy: over.fallback.storeCopy }),
        ...record,
      }),
    );
  }
  if (over.error !== undefined) {
    await db.insert(jobs).values({
      kind: 'convert',
      programId: id,
      mediaId: media.id,
      queue: 'convert',
      bullmqJobId: `convert-${media.id}`,
      state: 'failed',
      error: over.error,
    });
  }
  // 同じ記録の行を同じ録画に結ぶ（録画の番号は、書く側が付ける）
  return media.id;
}

const statusOf = async (mediaId: number) =>
  (await db.select().from(programMedia).where(eq(programMedia.id, mediaId)))[0]?.status;

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  await seed(db);
  const [storage] = await db
    .insert(storages)
    .values({ name: 'cf', kind: 'archive', path: '/srv/mirune/archive/cf' })
    .returning({ id: storages.id });
  const [channel] = await db
    .insert(channels)
    .values({
      networkId: 32736,
      serviceId: 1072,
      mirakcServiceId: 3273601072,
      name: '失敗の局',
      type: 'GR',
      channel: '27',
      transportGroup: 'GR27',
      timeshiftEnabled: true,
    })
    .returning({ id: channels.id });
  if (storage === undefined || channel === undefined) throw new Error('準備に失敗した');
  storageId = storage.id;
  channelId = channel.id;
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
}, 60_000);

describe('失敗の数と一覧', () => {
  it('DR（放送画質）が残っている失敗のみ数え、一覧に出す。上書き済み・行なし・削除済みの失敗は数えない（行は残る）', async () => {
    const availableId = await add(100, 'failed', 'available', {
      error: '変換の検証に合格しなかった：長さ',
    });
    await add(101, 'failed', 'copied');
    await add(102, 'failed', 'detached');
    await add(103, 'failed', 'recording');
    const overwrittenId = await add(104, 'failed', 'overwritten');
    const noBroadcastId = await add(105, 'failed', null);
    const deletedBroadcastId = await add(106, 'failed', 'available', { deletedBroadcast: true });
    // 失敗でない行は数えない
    await add(107, 'queued', 'available');
    await add(108, 'ready', 'available');

    const status = await loadRecordingStatus(db);
    const channel = status.channels.find((c) => c.id === channelId);
    expect(channel).toMatchObject({ convertFailed: 4, convertQueued: 1 });

    // ホームのバナーも同じ数
    const home = summarizeHomeStatus({
      channels: status.channels,
      archive: [],
      hosts: [],
    });
    expect(home.alerts).toContain('変換に失敗した番組が4本あります。');

    const list = await listConvertFailures(db);
    expect(list.map((f) => f.programId).sort()).toEqual([100, 101, 102, 103]);
    expect(list.find((f) => f.programId === 100)).toMatchObject({
      mediaId: availableId,
      programName: '失敗の番組100',
      channelName: '失敗の局',
      error: '変換の検証に合格しなかった：長さ',
    });
    expect(list.find((f) => f.programId === 101)?.error).toBeNull();

    // 数えない失敗の行も、消さない
    for (const id of [overwrittenId, noBroadcastId, deletedBroadcastId]) {
      expect(await statusOf(id)).toBe('failed');
    }
  });

  it('DRが上書きされたら、数からも一覧からも外れる', async () => {
    const mediaId = await add(110, 'failed', 'available');
    expect((await listConvertFailures(db)).some((f) => f.mediaId === mediaId)).toBe(true);
    // 突き合わせが、mirakcから消えた記録の放送画質の行をoverwrittenにする
    await db
      .update(programMedia)
      .set({ status: 'overwritten' })
      .where(and(eq(programMedia.programId, 110), eq(programMedia.kind, 'broadcast')));
    expect(await statusOf(mediaId)).toBe('failed');
    expect((await listConvertFailures(db)).some((f) => f.mediaId === mediaId)).toBe(false);
  });
});

describe('retryConvert', () => {
  it('DRが残っていれば変換待ちに戻す。二度押しても同じ（すでに待ち）', async () => {
    const mediaId = await add(200, 'failed', 'available');
    expect(await retryConvert(db, mediaId)).toEqual({ status: 'requeued', programId: 200 });
    expect(await statusOf(mediaId)).toBe('queued');
    expect(await retryConvert(db, mediaId)).toEqual({ status: 'already' });
    expect(await statusOf(mediaId)).toBe('queued');
    expect((await listConvertFailures(db)).some((f) => f.mediaId === mediaId)).toBe(false);
  });

  it('DRが上書きされていればgone。行は失敗のまま残る', async () => {
    const overwritten = await add(201, 'failed', 'overwritten');
    const noBroadcast = await add(202, 'failed', null);
    expect(await retryConvert(db, overwritten)).toEqual({ status: 'gone' });
    expect(await retryConvert(db, noBroadcast)).toEqual({ status: 'gone' });
    expect(await statusOf(overwritten)).toBe('failed');
    expect(await statusOf(noBroadcast)).toBe('failed');
  });

  it('失敗でない行はnot_failed、変換中はalready、ない行はnot_found、放送画質の行は対象にしない', async () => {
    const ready = await add(203, 'ready', 'available');
    const encoding = await add(204, 'encoding', 'available');
    expect(await retryConvert(db, ready)).toEqual({ status: 'not_failed' });
    expect(await retryConvert(db, encoding)).toEqual({ status: 'already' });
    expect(await statusOf(encoding)).toBe('encoding');
    expect(await retryConvert(db, 999_999_999)).toEqual({ status: 'not_found' });
    const [broadcastRow] = await db
      .select({ id: programMedia.id })
      .from(programMedia)
      .where(and(eq(programMedia.programId, 203), eq(programMedia.kind, 'broadcast')));
    expect(await retryConvert(db, broadcastRow?.id ?? 0)).toEqual({ status: 'not_found' });
  });
});

describe('parseMediaId', () => {
  it('数字のみ、正の整数のみ', () => {
    expect(parseMediaId('12')).toBe(12);
    expect(parseMediaId('0')).toBeNull();
    expect(parseMediaId('-1')).toBeNull();
    expect(parseMediaId('1e3')).toBeNull();
    expect(parseMediaId('abc')).toBeNull();
    expect(parseMediaId('')).toBeNull();
  });
});

describe('ホームのバナーの「確認しました」（ユーザーごと）', () => {
  it('確認した人のバナーだけ消え、別の人には出る。失敗が増えたらまた出て、直ったら記録も消える', async () => {
    const [a, b] = await db
      .insert(users)
      .values([
        { login: 'viewer:dismiss-a', displayName: 'あ', sortOrder: 90 },
        { login: 'viewer:dismiss-b', displayName: 'い', sortOrder: 91 },
      ])
      .returning({ id: users.id });
    const aId = a?.id ?? 0;
    const bId = b?.id ?? 0;
    const failed = async () => {
      await add(300, 'failed', 'available');
      await add(301, 'failed', 'available');
    };
    await failed();

    const raw = await loadHomeStatus(db);
    const failureText = raw.alerts.find((t) => t.startsWith('変換に失敗した'));
    expect(failureText).toBeDefined();
    expect(raw.alertInfo.find((i) => i.key.startsWith('convert-failed:'))?.dismissible).toBe(true);

    // 偽の鍵は覚えない。今ある鍵のみ
    await dismissStatusAlerts(db, aId, ['作り物の鍵']);
    expect((await loadViewerStatus(db, aId)).alerts).toContain(failureText);

    const keys = raw.alertInfo.filter((i) => i.dismissible).map((i) => i.key);
    await dismissStatusAlerts(db, aId, keys);
    expect((await loadViewerStatus(db, aId)).alerts).not.toContain(failureText);
    expect((await loadViewerStatus(db, bId)).alerts).toContain(failureText);
    // 全録の状態の画面と通知が使う要約は、確認済みでも出す
    expect((await loadHomeStatus(db)).alerts).toContain(failureText);
    // 人を選んでいないとき（null）は、確認済みの記録を見ない
    expect((await loadViewerStatus(db, null)).alerts).toContain(failureText);

    // 失敗が増えたら、別の内容として出し直す
    await add(302, 'failed', 'available');
    const more = await loadViewerStatus(db, aId);
    expect(more.alerts.some((t) => t.startsWith('変換に失敗した'))).toBe(true);

    // 失敗がなくなったら、記録も消える（同じ件数でまた起きたら出る）
    await db.update(programMedia).set({ status: 'ready' }).where(eq(programMedia.status, 'failed'));
    expect(
      (await loadViewerStatus(db, aId)).alerts.some((t) => t.startsWith('変換に失敗した')),
    ).toBe(false);
    const [row] = await db
      .select({ d: users.dismissedStatusAlerts })
      .from(users)
      .where(eq(users.id, aId));
    expect(row?.d).toEqual([]);
  });
});

describe('変換の代わりにDR（放送画質）を残した失敗', () => {
  it('保存先に残せた失敗は、数（ホームのバナー・要約）に入れず、一覧には出して状態を添える。処理中・残せなかったは数える', async () => {
    const before = (await loadRecordingStatus(db)).channels.find((c) => c.id === channelId);
    const base = before?.convertFailed ?? 0;
    const kept = await add(700, 'failed', 'copied', { fallback: { storeCopy: null } });
    await add(701, 'failed', 'available', { fallback: { storeCopy: 'pending' } });
    await add(702, 'failed', 'available', { fallback: { storeCopy: 'copying' } });
    await add(703, 'failed', 'available', { fallback: { storeCopy: 'failed' } });

    const channel = (await loadRecordingStatus(db)).channels.find((c) => c.id === channelId);
    // 残せた番組（300）は数えない。残りの3本は、DRがまだ全録の記録にしかないので数える
    expect(channel?.convertFailed).toBe(base + 3);

    const list = await listConvertFailures(db);
    const stateOf = (programId: number) => list.find((f) => f.programId === programId)?.fallback;
    expect(stateOf(700)).toBe('kept');
    expect(stateOf(701)).toBe('copying');
    expect(stateOf(702)).toBe('copying');
    expect(stateOf(703)).toBe('failed');
    // 印のない失敗は、状態なし
    expect(list.find((f) => f.programId === 101)?.fallback ?? null).toBeNull();
    // 残せた番組の、変換のやり直しも
    expect(await retryConvert(db, kept)).toEqual({ status: 'requeued', programId: 700 });
  });
});
