import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as FsPromises from 'node:fs/promises';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CM_SOURCE_MAX_COUNT, CM_SOURCE_TTL_MS } from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import {
  CM_SOURCE_FILE,
  CM_SOURCE_MARKER,
  type CmSourceStore,
  claimCmSource,
  cmSourceKey,
  cmSourceRoot,
  evictCmSources,
  hasCmSource,
  keepCmSource,
  listCmSources,
  reuseOwnSource,
  sweepCmSources,
  writeCmSourceMarker,
} from './shared-source';

// 引き取りの競合（確かめたあと、移す前に消される）を起こすため、renameだけ差し替えられるようにする
const fsHooks = vi.hoisted(() => ({ beforeRename: null as null | (() => Promise<void>) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const hook = fsHooks.beforeRename;
      fsHooks.beforeRename = null;
      if (hook !== null) await hook();
      return actual.rename(from, to);
    },
  };
});

/*
 * 変換が残した録画データの置き場（cm-detection.md §4.22）を、本物のファイルと手元のRedisの代わり（Map）で確かめる。
 */

const NOW = 1_800_000_000_000;
let base: string;
let clock = NOW;
const redis = new Map<string, string>();

function store(worker = 'server'): CmSourceStore {
  return {
    workDir: base,
    worker,
    redis: {
      get: (key: string) => Promise.resolve(redis.get(key) ?? null),
      set: (key: string, value: string) => {
        redis.set(key, value);
        return Promise.resolve('OK');
      },
      del: (...keys: string[]) => {
        let n = 0;
        for (const key of keys.flat()) if (redis.delete(key)) n += 1;
        return Promise.resolve(n);
      },
    } as unknown as CmSourceStore['redis'],
    log: pino({ level: 'silent' }),
    now: () => clock,
  };
}

/** 変換の作業領域にsrc.tsを置く（中身はbytesの大きさ） */
async function convertSrc(mediaId: number, bytes = 1000): Promise<string> {
  const dir = join(base, String(mediaId));
  await mkdir(dir, { recursive: true });
  const src = join(dir, 'src.ts');
  await writeFile(src, Buffer.alloc(bytes, 0x47));
  return src;
}

// 試験では録画の番号を記録の番号と同じにする
const keepInput = (src: string, recordId = 100, bytes = 1000) => ({
  src,
  recordingId: recordId,
  recorder: 'ch_1',
  recordId,
  sizeBytes: bytes,
  startTimeMs: NOW - 3_600_000 + recordId,
  minFreePercent: 0,
  workSpaceFactor: 0,
});

const match = (recordId = 100, bytes = 1000) => ({
  recordingId: recordId,
  recorder: 'ch_1',
  recordId,
  sizeBytes: bytes,
  startTimeMs: NOW - 3_600_000 + recordId,
  expectedSizeBytes: bytes,
});

beforeEach(async () => {
  base = realpathSync(await mkdtemp(join(tmpdir(), 'mirune-cm-source-')));
  clock = NOW;
  redis.clear();
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('変換が残し、検出が引き取る', () => {
  it('残すとファイルが置き場に移り、Redisに持ち主が書かれる。引き取ると検出の作業領域へ移り、記録が消える', async () => {
    const src = await convertSrc(7);
    expect(await keepCmSource(store(), keepInput(src))).toEqual({ kept: true });
    await expect(stat(src)).rejects.toThrow();
    const dir = join(cmSourceRoot(base), cmSourceKey(100));
    expect((await stat(join(dir, CM_SOURCE_FILE))).size).toBe(1000);
    expect(JSON.parse(redis.get(redisKeys.cmSource(100)) ?? '{}')).toMatchObject({
      worker: 'server',
      recorder: 'ch_1',
      recordId: 100,
      sizeBytes: 1000,
    });
    expect(await hasCmSource(store(), 100)).toBe(true);

    const target = join(base, 'cm-detect-11');
    expect(await claimCmSource(store(), match(), target)).toBe(true);
    expect((await stat(join(target, CM_SOURCE_FILE))).size).toBe(1000);
    await expect(stat(dir)).rejects.toThrow();
    expect(redis.has(redisKeys.cmSource(100))).toBe(false);
  });

  it('記録と合わなければ（大きさ・録画の始まり）、使わずに消して取り出し直させる', async () => {
    await keepCmSource(store(), keepInput(await convertSrc(7)));
    const target = join(base, 'cm-detect-11');
    expect(await claimCmSource(store(), { ...match(), sizeBytes: 999 }, target)).toBe(false);
    expect(await hasCmSource(store(), 100)).toBe(false);
    expect(redis.size).toBe(0);

    await keepCmSource(store(), keepInput(await convertSrc(8)));
    expect(
      await claimCmSource(store(), { ...match(), startTimeMs: match().startTimeMs + 1 }, target),
    ).toBe(false);
    // 残っていない記録は引き取れない
    expect(await claimCmSource(store(), match(200), target)).toBe(false);
  });

  it('確かめてから移すまでの間に同じ置き場が消されたら（変換の準備の空け）、引き取れなかったとして取り出しへ進ませる', async () => {
    await keepCmSource(store(), keepInput(await convertSrc(7)));
    const dir = join(cmSourceRoot(base), cmSourceKey(100));
    fsHooks.beforeRename = async () => {
      await evictCmSources(store(), 1000);
    };
    const target = join(base, 'cm-detect-11');
    expect(await claimCmSource(store(), match(), target)).toBe(false);
    await expect(stat(dir)).rejects.toThrow();
    await expect(stat(target)).rejects.toThrow();
  });

  it('上限の本数に達していれば残さない。空きの下限を割るときも残さない', async () => {
    for (let i = 0; i < CM_SOURCE_MAX_COUNT; i += 1) {
      expect(await keepCmSource(store(), keepInput(await convertSrc(i), 100 + i))).toEqual({
        kept: true,
      });
    }
    const src = await convertSrc(99);
    expect(await keepCmSource(store(), keepInput(src, 199))).toEqual({
      kept: false,
      reason: 'count',
    });
    // 残さなかったファイルは変換の作業領域にそのまま（変換の片づけが消す）
    expect((await stat(src)).size).toBe(1000);
    await rm(cmSourceRoot(base), { recursive: true, force: true });
    expect(await keepCmSource(store(), { ...keepInput(src, 199), minFreePercent: 100 })).toEqual({
      kept: false,
      reason: 'space',
    });
  });

  it('前の試行が作業領域に残した録画データは、道具の途中の出力を消して使い直す', async () => {
    const target = join(base, 'cm-detect-11');
    await mkdir(target, { recursive: true });
    await writeFile(join(target, CM_SOURCE_FILE), Buffer.alloc(1000));
    await writeFile(join(target, 'chapter.txt'), 'x');
    await writeCmSourceMarker(target, {
      ...match(),
      keptAtMs: NOW,
      worker: 'server',
      minFreePercent: 0,
    });
    expect(await reuseOwnSource(target, match())).toBe(true);
    expect((await readdir(target)).sort()).toEqual([CM_SOURCE_FILE, CM_SOURCE_MARKER].sort());
    expect(await reuseOwnSource(target, match(100, 999))).toBe(false);
  });
});

describe('片づけ', () => {
  it('期限を過ぎたもの、持ち主の記録が消えたもの（coordinatorが要らないとした）を消す', async () => {
    await keepCmSource(store(), keepInput(await convertSrc(1), 101));
    clock = NOW + 30 * 60_000;
    await keepCmSource(store(), keepInput(await convertSrc(2), 102));
    await keepCmSource(store(), keepInput(await convertSrc(3), 103));
    // coordinatorが103を要らないとした
    redis.delete(redisKeys.cmSource(103));
    clock = NOW + CM_SOURCE_TTL_MS;
    const result = await sweepCmSources(store(), new Set());
    expect(result.evicted).toBe(2);
    const left = await listCmSources(store());
    expect(left.map((entry) => entry.marker?.recordId)).toEqual([102]);
    expect(redis.has(redisKeys.cmSource(101))).toBe(false);
    expect(redis.has(redisKeys.cmSource(102))).toBe(true);
  });

  it('ほかのマシンが写し直した（記録の持ち主が違う）ものは、自分のファイルだけ消し、記録は触らない', async () => {
    await keepCmSource(store(), keepInput(await convertSrc(1), 101));
    redis.set(
      redisKeys.cmSource(101),
      JSON.stringify({
        worker: 'enc2',
        recordingId: 101,
        recorder: 'ch_1',
        recordId: 101,
        sizeBytes: 1000,
        startTimeMs: 0,
        keptAtMs: NOW,
      }),
    );
    clock = NOW + 20 * 60_000;
    await sweepCmSources(store(), new Set());
    expect(await hasCmSource(store(), 101)).toBe(false);
    expect(redis.has(redisKeys.cmSource(101))).toBe(true);
  });

  it('検出の作業領域の残りは、このマシンで動いていない行のもので、期限より古いものだけ消す', async () => {
    for (const id of [11, 12, 13]) await mkdir(join(base, `cm-detect-${id}`), { recursive: true });
    const old = (NOW - CM_SOURCE_TTL_MS - 60_000) / 1000;
    await utimes(join(base, 'cm-detect-11'), old, old);
    await utimes(join(base, 'cm-detect-12'), old, old);
    await utimes(join(base, 'cm-detect-13'), NOW / 1000, NOW / 1000);
    const result = await sweepCmSources(store(), new Set([12]));
    expect(result.detectDirs).toBe(1);
    const names = (await readdir(base)).sort();
    expect(names).toContain('cm-detect-12');
    expect(names).toContain('cm-detect-13');
    expect(names).not.toContain('cm-detect-11');
  });

  it('変換・検出の準備で空きが足りなければ、録画の新しいものから要る分だけ消す', async () => {
    await keepCmSource(store(), keepInput(await convertSrc(1, 1000), 101));
    await keepCmSource(store(), keepInput(await convertSrc(2, 1000), 102));
    await keepCmSource(store(), keepInput(await convertSrc(3, 1000), 103));
    const freed = await evictCmSources(store(), 1500);
    expect(freed).toBeGreaterThanOrEqual(2000);
    const left = await listCmSources(store());
    expect(left.map((entry) => entry.marker?.recordId)).toEqual([101]);
    // 使おうとしているものは消さない
    expect(await evictCmSources(store(), 10_000, cmSourceKey(101))).toBe(0);
    expect(await hasCmSource(store(), 101)).toBe(true);
    // 印の中身は読める
    const dir = join(cmSourceRoot(base), cmSourceKey(101));
    expect(JSON.parse(await readFile(join(dir, CM_SOURCE_MARKER), 'utf8'))).toMatchObject({
      recordId: 101,
    });
  });
});
