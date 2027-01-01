import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MirakcClient } from '@mirune/shared/mirakc';
import { CM_COPY_UNREADABLE_ERROR } from '@mirune/shared/domain';
import { timeshiftClient } from '../../adapters/timeshift-client';
import { MockMirakc } from '../../testing/mock-mirakc';
import { CmJobFailed } from './common';
import { fetchRecord } from './fetch-record';

/*
 * 全録から外した局の記録（ring）は、records APIを使わず、リングを直接読んで作業領域に写す（cm-detection.md §4.24）。
 */

const RECORD_ID = 1793983367;
let root: string;
let ringRoot: string;
let workDir: string;

/** 呼ばれたら失敗するクライアント（リングを読むときは、mirakcのAPIを使わない） */
const noApi = new Proxy(
  {},
  {
    get: () => () => {
      throw new Error('mirakcのAPIは使わない');
    },
  },
) as MirakcClient;

/** 188バイトのパケットが並ぶだけの合成データ（先頭が0x47） */
const record = (() => {
  const buffer = Buffer.alloc(188 * 400);
  for (let i = 0; i < buffer.length; i += 188) buffer[i] = 0x47;
  for (let i = 0; i < buffer.length; i += 1) if (i % 188 !== 0) buffer[i] = i % 251;
  return buffer;
})();

async function placeRing(startPos = 188 * 7) {
  const dir = join(ringRoot, 'orphan');
  await mkdir(dir, { recursive: true });
  const ring = Buffer.alloc(record.length, 0xff);
  for (let i = 0; i < record.length; i += 1) ring[(startPos + i) % record.length] = record[i] ?? 0;
  const tsFile = join(dir, 'x.ts');
  const dataFile = join(dir, 'x.json');
  await writeFile(tsFile, ring);
  await writeFile(
    dataFile,
    JSON.stringify({ records: { [String(RECORD_ID)]: { start: { pos: startPos } } } }),
  );
  return { tsFile, dataFile };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'mirune-fetch-record-'));
  ringRoot = join(root, 'ring');
  workDir = join(root, 'work');
  await mkdir(ringRoot, { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const base = () => ({
  client: noApi,
  recorder: 'ch_3273601024',
  recordId: RECORD_ID,
  workDir,
  signal: new AbortController().signal,
  expectedSizeBytes: record.length,
});

describe('fetchRecord（全録から外した局のリング）', () => {
  it('リングを直接読んで、折り返しをまたぐ記録も、そのまま作業領域に写す', async () => {
    const files = await placeRing();
    const fetched = await fetchRecord({ ...base(), ring: { ...files, ringRoot } });
    expect(fetched).toMatchObject({ sizeBytes: record.length, reused: null });
    expect((await readFile(fetched.src)).equals(record)).toBe(true);
  });

  it('リングのファイルが置き場の外なら、読まずに、記録が消えたことにする', async () => {
    const outside = join(root, 'elsewhere');
    await mkdir(outside, { recursive: true });
    const tsFile = join(outside, 'x.ts');
    const dataFile = join(outside, 'x.json');
    await writeFile(tsFile, record);
    await writeFile(dataFile, '{}');
    const error: unknown = await fetchRecord({
      ...base(),
      ring: { tsFile, dataFile, ringRoot },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CmJobFailed);
    expect((error as CmJobFailed).reason).toBe('record_gone');
  });

  it('data-fileに記録がなければ、記録が消えたことにする', async () => {
    const files = await placeRing();
    await writeFile(files.dataFile, JSON.stringify({ records: {} }));
    const error: unknown = await fetchRecord({ ...base(), ring: { ...files, ringRoot } }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CmJobFailed);
    expect((error as CmJobFailed).reason).toBe('record_gone');
  });

  it('記録の大きさが分からなければ（0）、読まずに失敗にする', async () => {
    const files = await placeRing();
    const error: unknown = await fetchRecord({
      ...base(),
      expectedSizeBytes: 0,
      ring: { ...files, ringRoot },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CmJobFailed);
  });
});

/*
 * 「残す」でコピーした放送画質（archive）は、記録が生きていれば記録を先に読み、読めないときだけコピーを読む
 * （cm-detection.md §4.26）。記録とコピーは中身を変えて、どちらを読んだかを見分ける。
 */
describe('fetchRecord（「残す」でコピーした放送画質）', () => {
  const mock = new MockMirakc();
  const ALIVE = 1794200000;
  const GONE = 1794200500;
  let baseUrl: string;
  let archiveRoot: string;
  /** 記録のほうの中身（コピーとは1バイトだけ違う） */
  const streamed = Buffer.from(record);
  streamed[1] = 0x01;

  const makeRecord = (id: number, size: number, recording = false) => ({
    id,
    startTime: id * 1000,
    duration: 60_000,
    size,
    recording,
    program: {
      id: 1,
      eventId: 1,
      serviceId: 211,
      networkId: 4,
      startAt: id * 1000,
      duration: 60_000,
      name: '合成',
    },
  });

  beforeAll(async () => {
    mock.addRecorder({
      name: 'ch_1',
      serviceId: 211,
      networkId: 4,
      mirakcServiceId: 400211,
      records: [makeRecord(ALIVE, record.length)],
    });
    mock.streams.set(`ch_1/${ALIVE}`, streamed);
    baseUrl = await mock.start();
  });
  afterAll(async () => {
    await mock.stop();
  });
  beforeEach(async () => {
    archiveRoot = join(root, 'archive');
    await mkdir(archiveRoot, { recursive: true });
  });

  const args = (recordId: number, path: string) => ({
    client: timeshiftClient(baseUrl),
    recorder: 'ch_1',
    recordId,
    workDir,
    signal: new AbortController().signal,
    expectedSizeBytes: record.length,
    archive: { path, archiveRoot },
  });
  const place = async (name = 'copy.ts', data: Buffer = record) => {
    const path = join(archiveRoot, name);
    await writeFile(path, data);
    return path;
  };

  it('記録が生きていれば、コピーがあっても記録を読む', async () => {
    const fetched = await fetchRecord(args(ALIVE, await place()));
    expect((await readFile(fetched.src)).equals(streamed)).toBe(true);
  });

  it('記録が上書きされていれば（404）、コピーのファイルを読む', async () => {
    const fetched = await fetchRecord(args(GONE, await place()));
    expect(fetched).toMatchObject({ sizeBytes: record.length, reused: null });
    expect((await readFile(fetched.src)).equals(record)).toBe(true);
  });

  it('記録の大きさが行の値（コピーの大きさ）と違えば、コピーのファイルを読む', async () => {
    const copy = record.subarray(0, 188 * 300);
    const path = await place('trimmed.ts', copy);
    const fetched = await fetchRecord({ ...args(ALIVE, path), expectedSizeBytes: copy.length });
    expect(fetched.sizeBytes).toBe(copy.length);
    expect((await readFile(fetched.src)).equals(copy)).toBe(true);
  });

  it('コピーが保存先の外にあれば、読まずに、記録が消えたことにする', async () => {
    const outside = join(root, 'elsewhere.ts');
    await writeFile(outside, record);
    const error: unknown = await fetchRecord(args(GONE, outside)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CmJobFailed);
    expect((error as CmJobFailed).reason).toBe('record_gone');
    expect((error as CmJobFailed).message).toBe(CM_COPY_UNREADABLE_ERROR);
  });

  it('コピーのファイルがなければ、記録が消えたことにする', async () => {
    const error: unknown = await fetchRecord(args(GONE, join(archiveRoot, 'none.ts'))).catch(
      (e: unknown) => e,
    );
    expect((error as CmJobFailed).reason).toBe('record_gone');
  });

  it('コピーの大きさが行の値と違えば、読まない', async () => {
    const path = await place('short.ts', record.subarray(0, 188 * 10));
    const error: unknown = await fetchRecord(args(GONE, path)).catch((e: unknown) => e);
    expect((error as CmJobFailed).reason).toBe('record_gone');
  });

  it('archiveがなければ、これまでどおり記録が上書きされていたとして失敗にする', async () => {
    const error: unknown = await fetchRecord({
      client: timeshiftClient(baseUrl),
      recorder: 'ch_1',
      recordId: GONE,
      workDir,
      signal: new AbortController().signal,
      expectedSizeBytes: record.length,
    }).catch((e: unknown) => e);
    expect((error as CmJobFailed).message).toBe('記録が上書きされていた');
  });
});
