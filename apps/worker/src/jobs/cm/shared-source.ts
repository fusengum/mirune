/**
 * 変換でコピーした録画データ（src.ts）を、同じ番組のCMの位置を調べる処理が使い回すための保存・引き取り・片づけ。
 *
 * ファイルは持ち主のマシンの作業領域`<MIRUNE_WORK_DIR>/cm-source/rec-<録画の番号>/`に、マーカー（source.json）と
 * 一緒に置く。変換の作業領域と同じファイルシステムなので、移すのはrenameのみ（書き直さない）。
 * - 残す（{@link keepCmSource}）：変換の終わりに。上限（本数・空き）を超えるなら残さない
 * - 引き取る（{@link claimCmSource}）：検出の準備で。中身が同じ録画かを確かめ、検出の作業領域へrenameで移す
 * - 片づけ（{@link sweepCmSources}）：1分ごと。期限切れ・マーカーのないもの・持ち主の記録が消えたもの・上限を超えたものを消す
 *
 * どのマシンが持っているかは、Redisの記録（`redisKeys.cmSource`）で伝える。DBには書かない（encoderはDBにつながない）。
 * 呼ぶのは、変換のジョブ（keep）、cm-detectのジョブ（claim・evict）、encoderの定期処理（sweep）。
 *
 * @see docs/design/cm-detection.md §4.22
 * @module
 */
import { readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Redis } from 'ioredis';
import type { Logger } from 'pino';
import {
  CM_SOURCE_TTL_MS,
  type CmSourceEntry,
  type CmSourceEvictReason,
  type CmSourceKeepRefusal,
  type CmSourceMarker,
  type CmSourceRecord,
  cmSourceKeepRefusal,
  cmSourceMarkerSchema,
  cmSourceMatches,
  cmSourceRecordSchema,
  pickCmSourcesToEvict,
} from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import { ensureDir, fsSpace, resolveInside } from '../../adapters/storage';

/** 作業領域の下の、残した録画データを置くディレクトリの名前 */
export const CM_SOURCE_DIR = 'cm-source';
/** 録画ごとのディレクトリにある、マーカーのファイル名 */
export const CM_SOURCE_MARKER = 'source.json';
/** 録画ごとのディレクトリにある、録画データのファイル名 */
export const CM_SOURCE_FILE = 'src.ts';

/** 残した録画データの保存先と、その記録に使うRedis・ログ */
export interface CmSourceStore {
  /** MIRUNE_WORK_DIR */
  workDir: string;
  /** このマシンの名前（workers.name） */
  worker: string;
  /** 残した録画データの記録を読み書きするRedis */
  redis: Pick<Redis, 'get' | 'set' | 'del'>;
  log: Logger;
  /** 現在時刻（ミリ秒）。テストで差し替える */
  now?: () => number;
}

/**
 * 保存先の現在時刻を返す。
 *
 * @param store 保存先
 * @returns 現在時刻（ミリ秒）
 */
const nowOf = (store: CmSourceStore): number => (store.now ?? Date.now)();

/**
 * 録画ごとのディレクトリの名前を返す。キーは録画の番号（docs/design/program-identity.md §4.3）。
 *
 * @param recordingId 録画の番号
 * @returns ディレクトリの名前（`rec-<録画の番号>`）
 */
export const cmSourceKey = (recordingId: number): string => `rec-${recordingId}`;

/**
 * 残した録画データを置くディレクトリのパスを返す。
 *
 * @param workDir 作業領域のルート（MIRUNE_WORK_DIR）
 * @returns `<workDir>/cm-source`の絶対パス
 */
export const cmSourceRoot = (workDir: string): string => resolveInside(workDir, CM_SOURCE_DIR);

/**
 * 録画ごとのディレクトリのパスを返す。
 *
 * @param store 保存先
 * @param key 録画ごとのディレクトリの名前
 * @returns ディレクトリの絶対パス
 */
const dirOf = (store: CmSourceStore, key: string): string =>
  resolveInside(cmSourceRoot(store.workDir), key);

/**
 * ディレクトリのマーカー（source.json）を読む。
 *
 * @param dir 録画ごとのディレクトリ
 * @returns マーカー。ない・壊れている・形が違えばnull
 */
export async function readCmSourceMarker(dir: string): Promise<CmSourceMarker | null> {
  try {
    const parsed = cmSourceMarkerSchema.safeParse(
      JSON.parse(await readFile(join(dir, CM_SOURCE_MARKER), 'utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * ディレクトリにマーカー（source.json）を書く。
 *
 * @param dir 録画ごとのディレクトリ
 * @param marker 書くマーカー
 */
export async function writeCmSourceMarker(dir: string, marker: CmSourceMarker): Promise<void> {
  await writeFile(join(dir, CM_SOURCE_MARKER), JSON.stringify(marker));
}

/**
 * Redisの記録（どのマシンが残しているか）を読む。
 *
 * @param redis Redis
 * @param recordingId 録画の番号
 * @returns 記録。ない・形が違えばnull
 */
export async function readCmSourceRecord(
  redis: Pick<Redis, 'get'>,
  recordingId: number,
): Promise<CmSourceRecord | null> {
  const raw = await redis.get(redisKeys.cmSource(recordingId));
  if (raw === null) return null;
  try {
    const parsed = cmSourceRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * ディレクトリ直下のファイルの大きさの合計を数える。
 *
 * @param dir 数えるディレクトリ
 * @returns 合計（バイト）。読めなければ0
 */
async function dirBytes(dir: string): Promise<number> {
  try {
    const names = await readdir(dir);
    let total = 0;
    for (const name of names) {
      try {
        total += (await stat(join(dir, name))).size;
      } catch {
        // 消えた
      }
    }
    return total;
  } catch {
    return 0;
  }
}

/**
 * このマシンに残している録画データの一覧を作る。持ち主の記録（Redis）も読む。
 *
 * @param store 保存先
 * @returns 録画ごとのディレクトリの情報
 */
export async function listCmSources(store: CmSourceStore): Promise<CmSourceEntry[]> {
  const root = cmSourceRoot(store.workDir);
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  const entries: CmSourceEntry[] = [];
  for (const key of names) {
    const dir = join(root, key);
    let mtimeMs: number;
    try {
      const info = await stat(dir);
      if (!info.isDirectory()) continue;
      mtimeMs = info.mtimeMs;
    } catch {
      continue;
    }
    const marker = await readCmSourceMarker(dir);
    // 記録が別のマシンを指すのは、そのマシンがコピーし直した（または残し直した）とき。Redisが読めないときは、
    // 要らなくなったと決めつけない（自分のものとして扱う）
    let owner: string | null = null;
    if (marker !== null) {
      try {
        owner = (await readCmSourceRecord(store.redis, marker.recordingId))?.worker ?? null;
      } catch {
        owner = store.worker;
      }
    }
    entries.push({ key, marker, mtimeMs, bytes: await dirBytes(dir), owner });
  }
  return entries;
}

/**
 * 残した録画データを1件消す。持ち主が自分なら、Redisの記録も消す。
 *
 * @param store 保存先
 * @param entry 消すもの
 * @param reason 消す理由（ログに出す）
 */
async function removeEntry(
  store: CmSourceStore,
  entry: CmSourceEntry,
  reason: CmSourceEvictReason,
): Promise<void> {
  await rm(dirOf(store, entry.key), { recursive: true, force: true });
  // 自分の記録なら消す（ほかのマシンの記録は触らない）
  if (entry.marker !== null && entry.owner === store.worker) {
    await store.redis.del(redisKeys.cmSource(entry.marker.recordingId)).catch(() => undefined);
  }
  store.log.info(
    {
      key: entry.key,
      reason,
      sizeBytes: entry.bytes,
      ...(entry.marker === null ? {} : { recordingId: entry.marker.recordingId }),
    },
    'CMの位置を調べるために残した録画データを消した',
  );
}

/** {@link keepCmSource}の結果。残せなかったときは理由を持つ */
export type KeepResult = { kept: true } | { kept: false; reason: CmSourceKeepRefusal };

/**
 * 変換の終わりに、コピーした録画データを残す（docs/design/cm-detection.md §4.22の1）。srcは変換の作業領域のsrc.ts（同じファイルシステム）。
 * 残せなければ何もしない（変換の片づけが消す）。
 *
 * @param store 保存先
 * @param input 残す録画データと、その記録の指定。項目の意味は型のメンバーを参照
 * @returns 残したか。残さなかったときは理由
 */
export async function keepCmSource(
  store: CmSourceStore,
  input: {
    /** 変換の作業領域のsrc.ts */
    src: string;
    /** 録画の番号 */
    recordingId: number;
    /** 読む元の記録（どこから読むか） */
    recorder: string;
    /** 記録の番号 */
    recordId: number;
    /** 録画データの大きさ（バイト） */
    sizeBytes: number;
    /** 記録の開始時刻（ミリ秒） */
    startTimeMs: number;
    /** 残したあとに保つ、作業領域の空きの下限（%） */
    minFreePercent: number;
    /** 作業領域に要る空きの目安（録画の大きさに対する倍率） */
    workSpaceFactor: number;
  },
): Promise<KeepResult> {
  const key = cmSourceKey(input.recordingId);
  const entries = (await listCmSources(store)).filter((entry) => entry.key !== key);
  const space = await fsSpace(store.workDir);
  const refusal = cmSourceKeepRefusal({
    count: entries.filter((entry) => entry.marker !== null).length,
    // ファイルはもう作業領域にあるので、残したときの空きは今の空き
    freeBytes: space.freeBytes,
    totalBytes: space.totalBytes,
    sizeBytes: input.sizeBytes,
    minFreePercent: input.minFreePercent,
    workSpaceFactor: input.workSpaceFactor,
  });
  if (refusal !== null) return { kept: false, reason: refusal };
  const dir = dirOf(store, key);
  await rm(dir, { recursive: true, force: true });
  await ensureDir(dir);
  await rename(input.src, join(dir, CM_SOURCE_FILE));
  const keptAtMs = nowOf(store);
  const marker: CmSourceMarker = {
    recordingId: input.recordingId,
    recorder: input.recorder,
    recordId: input.recordId,
    sizeBytes: input.sizeBytes,
    startTimeMs: input.startTimeMs,
    keptAtMs,
    worker: store.worker,
    minFreePercent: input.minFreePercent,
  };
  await writeCmSourceMarker(dir, marker);
  const record: CmSourceRecord = {
    worker: store.worker,
    recordingId: input.recordingId,
    recorder: input.recorder,
    recordId: input.recordId,
    sizeBytes: input.sizeBytes,
    startTimeMs: input.startTimeMs,
    keptAtMs,
  };
  await store.redis.set(
    redisKeys.cmSource(input.recordingId),
    JSON.stringify(record),
    'PX',
    CM_SOURCE_TTL_MS,
  );
  return { kept: true };
}

/**
 * これからコピーする録画データ（まだファイルがない）を、変換のあと残せる見込みか。コピーし終えたあとの空きで、keepCmSourceと同じ判定をする。
 * 直接読みで「流しながらコピーする」かを、変換の前に決めるのに使う。
 *
 * @param store 保存先
 * @param input 残す見込みの録画データ。項目の意味は型のメンバーを参照
 * @returns 残せる見込みならtrue
 */
export async function wouldKeepCmSource(
  store: CmSourceStore,
  input: {
    /** 録画の番号 */
    recordingId: number;
    /** 録画データの大きさ（バイト） */
    sizeBytes: number;
    /** 残したあとに保つ、作業領域の空きの下限（%） */
    minFreePercent: number;
    /** 作業領域に要る空きの目安（録画の大きさに対する倍率） */
    workSpaceFactor: number;
    /** 変換の出来上がり（out.ts）の分。コピーを書いているあいだ、作業領域にあるので、空きから引く */
    reserveBytes?: number;
  },
): Promise<boolean> {
  const key = cmSourceKey(input.recordingId);
  const entries = (await listCmSources(store)).filter((entry) => entry.key !== key);
  const space = await fsSpace(store.workDir);
  return (
    cmSourceKeepRefusal({
      count: entries.filter((entry) => entry.marker !== null).length,
      freeBytes: space.freeBytes - input.sizeBytes - (input.reserveBytes ?? 0),
      totalBytes: space.totalBytes,
      sizeBytes: input.sizeBytes,
      minFreePercent: input.minFreePercent,
      workSpaceFactor: input.workSpaceFactor,
    }) === null
  );
}

/**
 * このマシンに、その録画の録画データが残っているか。中身は確かめない（検出の割り振りの判断に使う）。
 *
 * @param store 保存先
 * @param recordingId 録画の番号
 * @returns マーカーがあればtrue
 */
export async function hasCmSource(store: CmSourceStore, recordingId: number): Promise<boolean> {
  return (await readCmSourceMarker(dirOf(store, cmSourceKey(recordingId)))) !== null;
}

/** 残した録画データが、いまの記録と同じ録画かを確かめるための値 */
export interface SourceMatch {
  /** 録画の番号 */
  recordingId: number;
  /** 読む元の記録（どこから読むか） */
  recorder: string;
  /** 記録の番号 */
  recordId: number;
  /** 記録の大きさ（バイト） */
  sizeBytes: number;
  /** 記録の開始時刻（ミリ秒） */
  startTimeMs: number;
  /** 放送画質の行の大きさ（バイト）。0なら照合しない */
  expectedSizeBytes: number;
}

/**
 * ディレクトリのマーカーとsrc.tsが、記録と同じ録画かを確かめる。
 *
 * @param dir 録画ごとのディレクトリ
 * @param record いまの記録
 * @returns 同じ録画ならtrue
 */
async function matchesIn(dir: string, record: SourceMatch): Promise<boolean> {
  const marker = await readCmSourceMarker(dir);
  if (marker === null) return false;
  let fileBytes: number;
  try {
    fileBytes = (await stat(join(dir, CM_SOURCE_FILE))).size;
  } catch {
    return false;
  }
  return cmSourceMatches(marker, { ...record, fileBytes });
}

/**
 * 検出の作業領域に、前の試行が取り出した（引き取った）録画データが残っていて使えるか。使えるなら、録画データとマーカーの
 * ほかのもの（ツールの途中の出力）を消してtrue。
 *
 * @param targetDir 検出の作業領域
 * @param record いまの記録
 * @returns 使えるならtrue
 */
export async function reuseOwnSource(targetDir: string, record: SourceMatch): Promise<boolean> {
  if (!(await matchesIn(targetDir, record))) return false;
  const names = await readdir(targetDir).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((name) => name !== CM_SOURCE_FILE && name !== CM_SOURCE_MARKER)
      .map((name) => rm(join(targetDir, name), { recursive: true, force: true })),
  );
  return true;
}

/**
 * 残した録画データを、検出の作業領域targetDirへ引き取る（docs/design/cm-detection.md §4.22の2）。中身が同じ録画でなければ消してfalse。
 * 引き取ったらRedisの記録を消す（片づけの対象から外れ、ほかのマシンも待たない）。
 *
 * @param store 保存先
 * @param record いまの記録
 * @param targetDir 検出の作業領域
 * @returns 引き取れたらtrue。合わない・消えていたらfalse
 */
export async function claimCmSource(
  store: CmSourceStore,
  record: SourceMatch,
  targetDir: string,
): Promise<boolean> {
  const key = cmSourceKey(record.recordingId);
  const dir = dirOf(store, key);
  if ((await readCmSourceMarker(dir)) === null) return false;
  const redisKey = redisKeys.cmSource(record.recordingId);
  if (!(await matchesIn(dir, record))) {
    await rm(dir, { recursive: true, force: true });
    await store.redis.del(redisKey).catch(() => undefined);
    store.log.warn(
      { recordingId: record.recordingId },
      '残した録画データが今の記録と合わないので、使わずに消した',
    );
    return false;
  }
  await rm(targetDir, { recursive: true, force: true });
  try {
    await rename(dir, targetDir);
  } catch (error) {
    // 確かめてから移すまでの間に、同じマシンの変換の準備が空きを作るために消した（evictCmSources）。
    // 引き取れなかっただけなので、取り出しへ進む（試行を使わない）
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      store.log.info(
        { recordingId: record.recordingId },
        '残した録画データが引き取る前に消えたので、取り出し直す',
      );
      return false;
    }
    throw error;
  }
  await store.redis.del(redisKey).catch(() => undefined);
  return true;
}

/**
 * 作業領域の空きを作る（変換・検出の準備で空きが足りないとき。docs/design/cm-detection.md §4.22の3）。残した録画データを、録画の新しいものから、
 * needBytesだけ空くまで消す。exceptKeyは消さない（いま使おうとしているもの）。
 *
 * @param store 保存先
 * @param needBytes 空けたい大きさ（バイト）
 * @param exceptKey 消さない録画ごとのディレクトリの名前
 * @returns 空いた大きさ（バイト）
 */
export async function evictCmSources(
  store: CmSourceStore,
  needBytes: number,
  exceptKey?: string,
): Promise<number> {
  if (needBytes <= 0) return 0;
  const entries = (await listCmSources(store)).filter((entry) => entry.key !== exceptKey);
  if (entries.length === 0) return 0;
  // 先に、どのみち消すもの（期限切れ・マーカーのないもの・持ち主の記録が消えたもの）。空きの下限は見ない
  const stale = pickCmSourcesToEvict({
    entries,
    nowMs: nowOf(store),
    worker: store.worker,
    freeBytes: Number.MAX_SAFE_INTEGER,
    totalBytes: 0,
  });
  const staleKeys = new Set(stale.map((pick) => pick.key));
  // 足りなければ、録画の新しいもの（検出の順番が最も後になるもの）から
  const rest = entries
    .filter((entry) => !staleKeys.has(entry.key) && entry.marker !== null)
    .sort(
      (a, b) =>
        (b.marker?.startTimeMs ?? 0) - (a.marker?.startTimeMs ?? 0) ||
        (b.marker?.keptAtMs ?? 0) - (a.marker?.keptAtMs ?? 0),
    );
  const order: { entry: CmSourceEntry; reason: CmSourceEvictReason }[] = [
    ...stale.flatMap((pick) => {
      const entry = entries.find((e) => e.key === pick.key);
      return entry === undefined ? [] : [{ entry, reason: pick.reason }];
    }),
    ...rest.map((entry) => ({ entry, reason: 'space' as const })),
  ];
  let freed = 0;
  for (const { entry, reason } of order) {
    if (freed >= needBytes && reason === 'space') break;
    await removeEntry(store, entry, reason);
    freed += entry.bytes;
  }
  return freed;
}

/** 検出の作業領域（cm-detect-<行の番号>）の名前 */
const DETECT_DIR = /^cm-detect-(\d+)$/;

/**
 * 片づけ（1分ごと。docs/design/cm-detection.md §4.22の4・5）：残した録画データのうち、期限切れ・マーカーのないもの・持ち主の記録が消えたもの・
 * 上限を超えたもの・空きの下限を割るものを消す。検出の作業領域のうち、このマシンで動いていない行のもので、
 * 期限より古いもの（別のマシンに移った、終わり方が分からない）も消す。
 *
 * @param store 保存先
 * @param runningAnalyses このマシンで動いている検出の行の番号
 * @returns 消した録画データの数と、消した検出の作業領域の数
 */
export async function sweepCmSources(
  store: CmSourceStore,
  runningAnalyses: ReadonlySet<number>,
): Promise<{ evicted: number; detectDirs: number }> {
  const entries = await listCmSources(store);
  let evicted = 0;
  if (entries.length > 0) {
    const space = await fsSpace(store.workDir);
    const picked = pickCmSourcesToEvict({
      entries,
      nowMs: nowOf(store),
      worker: store.worker,
      freeBytes: space.freeBytes,
      totalBytes: space.totalBytes,
    });
    for (const pick of picked) {
      const entry = entries.find((e) => e.key === pick.key);
      if (entry === undefined) continue;
      await removeEntry(store, entry, pick.reason);
      evicted += 1;
    }
  }
  let detectDirs = 0;
  const names = await readdir(store.workDir).catch(() => [] as string[]);
  for (const name of names) {
    const match = DETECT_DIR.exec(name);
    if (match === null || runningAnalyses.has(Number(match[1]))) continue;
    const dir = join(store.workDir, name);
    try {
      const info = await stat(dir);
      if (nowOf(store) - info.mtimeMs < CM_SOURCE_TTL_MS) continue;
    } catch {
      continue;
    }
    await rm(dir, { recursive: true, force: true });
    detectDirs += 1;
    store.log.info({ dir: name }, 'CMの位置を調べる作業領域の残りを消した');
  }
  return { evicted, detectDirs };
}
