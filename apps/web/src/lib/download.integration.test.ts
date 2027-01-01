import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Database,
  channels,
  createDb,
  programMedia,
  programs,
  runMigrations,
  storages,
} from '@mirune/shared/db';
import { DOWNLOAD_CONTENT_TYPE, contentDisposition } from '@mirune/shared/download';
import { fileResponse } from './file-response';
import { getDownloadTarget } from './programs';
import { type TestService, startTestPostgres, withRecording } from '@mirune/shared/testing';

/*
 * ダウンロードの対象を、本物のPostgres（testcontainers）で確かめる：どの実体がどの再生元になり、ファイル名と
 * 録画中の判定がどうなるか。変換済みは保存先のファイルをそのまま返し、Rangeと再開が元と一致する。
 */

const migrationsFolder = fileURLToPath(
  new URL('../../../../packages/shared/src/db/migrations', import.meta.url),
);

let pg: TestService;
let handle: ReturnType<typeof createDb>;
let db: Database;
let dir: string;
const mediaId: Record<string, number> = {};
const original = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 13 + (i >> 4)) % 256));

beforeAll(async () => {
  pg = await startTestPostgres();
  handle = createDb(pg.url, { max: 4 });
  db = handle.db;
  await runMigrations(db, migrationsFolder);
  dir = await mkdtemp(join(tmpdir(), 'mirune-dl-'));
  await mkdir(join(dir, 'archive'), { recursive: true });

  const [ring] = await db
    .insert(storages)
    .values({ name: 'ring', kind: 'ring', path: '/srv/mirune/ring/server1' })
    .returning();
  const [archive] = await db
    .insert(storages)
    .values({ name: 'archive', kind: 'archive', path: join(dir, 'archive') })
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
      ringStorageId: ring?.id ?? null,
    })
    .returning();
  if (channel === undefined || archive === undefined) throw new Error('準備に失敗した');

  const file = join(dir, 'archive', 'converted.ts');
  await writeFile(file, original);

  // 2026-11-07 19:30（日本時間）の番組。UTCでは10:30
  const startAt = new Date('2026-11-07T10:30:00Z');
  const addProgram = async (id: number, name: string) => {
    await db
      .insert(programs)
      .overridingSystemValue()
      .values({
        id,
        mirakcProgramId: id,
        channelId: channel.id,
        eventId: id % 1000,
        startAt,
        endAt: new Date(startAt.getTime() + 3_600_000),
        durationMs: 3_600_000,
        name,
      });
  };
  const addMedia = async (
    key: string,
    values: Partial<typeof programMedia.$inferInsert> & { programId: number },
  ) => {
    const [row] = await db
      .insert(programMedia)
      .values(
        await withRecording(db, {
          kind: 'broadcast',
          status: 'available',
          mirakcRecorder: 'ch_3273801040',
          mirakcRecordId: 1_794_000_000 + (values.programId % 1000),
          durationMs: 3_600_000,
          sizeBytes: 7_500_000_000,
          ...values,
        }),
      )
      .returning({ id: programMedia.id });
    if (row === undefined) throw new Error('実体を作れなかった');
    mediaId[key] = row.id;
  };

  await addProgram(327380104010001, 'ニュース/天気: 「今日」の?');
  await addMedia('converted', {
    programId: 327380104010001,
    kind: 'converted',
    status: 'ready',
    path: file,
    storageId: archive.id,
  });
  await addMedia('available', { programId: 327380104010001 });

  await addProgram(327380104010002, '録画中の番組');
  await addMedia('recording', { programId: 327380104010002, status: 'recording' });

  await addProgram(327380104010003, '残した番組');
  await addMedia('copied', {
    programId: 327380104010003,
    status: 'copied',
    path: join(dir, 'archive', 'copy.ts'),
    storageId: archive.id,
  });

  await addProgram(327380104010004, '外した局');
  await addMedia('detached', {
    programId: 327380104010004,
    status: 'detached',
    path: '/srv/mirune/ring/server1/orphan/3273801040.ts.1794000100',
    dataPath: '/srv/mirune/ring/server1/orphan/3273801040.json.1794000100',
    storageId: ring?.id ?? null,
  });

  await addProgram(327380104010005, '上書き済み');
  await addMedia('overwritten', { programId: 327380104010005, status: 'overwritten' });
}, 240_000);

afterAll(async () => {
  await handle.close();
  await pg.stop();
  await rm(dir, { recursive: true, force: true });
}, 60_000);

describe('getDownloadTarget', () => {
  it('変換済み：保存先のファイルが再生元で、ファイル名は「放送日_局_番組名.ts」（使えない文字は置き換える）', async () => {
    const target = await getDownloadTarget(db, mediaId.converted ?? 0);
    expect(target?.source).toMatchObject({ kind: 'converted' });
    expect(target?.recording).toBe(false);
    // 日本時間の日付。UTCでは10:30でも11/7だが、日をまたぐ時刻でも日本時間で数える
    expect(target?.fileName).toBe('20261107_日テレ１_ニュース／天気： 「今日」の？.ts');
  });

  it('DR（全録中）：リングの場所が付く。録画中ではない', async () => {
    const target = await getDownloadTarget(db, mediaId.available ?? 0);
    expect(target?.source).toMatchObject({
      kind: 'broadcast',
      recorder: 'ch_3273801040',
    });
    expect(target?.recording).toBe(false);
  });

  it('録画中のDRはrecordingになる（録画が完了するまでダウンロードできない）', async () => {
    const target = await getDownloadTarget(db, mediaId.recording ?? 0);
    expect(target?.source.kind).toBe('broadcast');
    expect(target?.recording).toBe(true);
  });

  it('残した番組と全録から外した局のDRは、それぞれの再生元になる', async () => {
    expect((await getDownloadTarget(db, mediaId.copied ?? 0))?.source.kind).toBe('broadcast_copy');
    expect((await getDownloadTarget(db, mediaId.detached ?? 0))?.source.kind).toBe(
      'broadcast_detached',
    );
  });

  it('上書き済み・存在しない番号はダウンロードできない', async () => {
    expect(await getDownloadTarget(db, mediaId.overwritten ?? 0)).toBeNull();
    expect(await getDownloadTarget(db, 999_999)).toBeNull();
  });
});

describe('変換済みのダウンロード（保存先のファイルをそのまま返す）', () => {
  const path = () => join(dir, 'archive', 'converted.ts');
  const options = {
    contentType: DOWNLOAD_CONTENT_TYPE,
    cacheControl: 'private, no-store',
    headers: { 'content-disposition': contentDisposition('20261107_日テレ１_ニュース.ts') },
  };

  it('全体が元と一致し、ファイル名はContent-Dispositionで渡す', async () => {
    const response = await fileResponse(path(), {
      ...options,
      range: null,
      validators: { ifRange: null },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('video/mp2t');
    expect(response.headers.get('content-disposition')).toContain("filename*=UTF-8''20261107_");
    expect(Buffer.from(await response.arrayBuffer()).equals(original)).toBe(true);
  });

  it('途中から再開すると、元の続きと一致する（If-RangeにETagを使う）', async () => {
    const first = await fileResponse(path(), {
      ...options,
      range: null,
      validators: { ifRange: null },
    });
    const etag = first.headers.get('etag') ?? '';
    await first.arrayBuffer();
    const resumed = await fileResponse(path(), {
      ...options,
      range: 'bytes=1234-',
      validators: { ifRange: etag },
    });
    expect(resumed.status).toBe(206);
    expect(resumed.headers.get('content-range')).toBe(`bytes 1234-4999/${original.length}`);
    expect(Buffer.from(await resumed.arrayBuffer()).equals(original.subarray(1234))).toBe(true);
  });
});
