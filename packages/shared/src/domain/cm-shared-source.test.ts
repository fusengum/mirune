import { describe, expect, it } from 'vitest';
import {
  CM_SOURCE_MAX_COUNT,
  CM_SOURCE_ORPHAN_GRACE_MS,
  CM_SOURCE_TTL_MS,
  type CmSourceEntry,
  type CmSourceMarker,
  cmSourceFreeFloor,
  cmSourceKeepRefusal,
  cmSourceMatches,
  pickCmSourcesToEvict,
} from './cm-shared-source';

const GB = 1024 ** 3;
const NOW = 1_800_000_000_000;

const marker = (over: Partial<CmSourceMarker> = {}): CmSourceMarker => ({
  recordingId: 7,
  recorder: 'ch_1',
  recordId: 100,
  sizeBytes: 7 * GB,
  startTimeMs: NOW - 3 * 3_600_000,
  keptAtMs: NOW - 30 * 60_000,
  worker: 'server',
  minFreePercent: 5,
  ...over,
});

const entry = (key: string, over: Partial<CmSourceEntry> = {}): CmSourceEntry => ({
  key,
  marker: marker(),
  mtimeMs: NOW - 30 * 60_000,
  bytes: 7 * GB,
  owner: 'server',
  ...over,
});

describe('残した録画データが同じ録画か（docs/design/cm-detection.md §4.22の2）', () => {
  const record = {
    recordingId: 7,
    recorder: 'ch_1',
    recordId: 100,
    sizeBytes: 7 * GB,
    startTimeMs: marker().startTimeMs,
    expectedSizeBytes: 7 * GB,
    fileBytes: 7 * GB,
  };

  it('記録・大きさ・録画の始まりがすべて同じなら使う', () => {
    expect(cmSourceMatches(marker(), record)).toBe(true);
    // 積んだときの大きさが分からない（0）なら見ない
    expect(cmSourceMatches(marker(), { ...record, expectedSizeBytes: 0 })).toBe(true);
  });

  it('どれかが違えば使わない', () => {
    expect(cmSourceMatches(marker(), { ...record, recordId: 101 })).toBe(false);
    expect(cmSourceMatches(marker(), { ...record, recorder: 'ch_2' })).toBe(false);
    // 別の録画の番号
    expect(cmSourceMatches(marker(), { ...record, recordingId: 8 })).toBe(false);
    // 上書きが始まって記録が縮んだ
    expect(cmSourceMatches(marker(), { ...record, sizeBytes: 6 * GB })).toBe(false);
    // 途中で切れたファイル
    expect(cmSourceMatches(marker(), { ...record, fileBytes: 5 * GB })).toBe(false);
    // 記録の立て直しで、同じidが別の録画になった
    expect(cmSourceMatches(marker(), { ...record, startTimeMs: record.startTimeMs + 1 })).toBe(
      false,
    );
    expect(cmSourceMatches(marker(), { ...record, expectedSizeBytes: 8 * GB })).toBe(false);
  });
});

describe('変換のあとに残すか（docs/design/cm-detection.md §4.22の1・3）', () => {
  const base = {
    count: 0,
    freeBytes: 500 * GB,
    totalBytes: 4000 * GB,
    sizeBytes: 7 * GB,
    minFreePercent: 5,
    workSpaceFactor: 2.5,
  };

  it('上限の本数に達していなければ、空きが足りる限り残す', () => {
    expect(cmSourceKeepRefusal(base)).toBeNull();
    expect(cmSourceKeepRefusal({ ...base, count: CM_SOURCE_MAX_COUNT - 1 })).toBeNull();
    expect(cmSourceKeepRefusal({ ...base, count: CM_SOURCE_MAX_COUNT })).toBe('count');
  });

  it('次の変換1本分（録画の2.5倍）が残らないなら残さない', () => {
    expect(cmSourceKeepRefusal({ ...base, totalBytes: 100 * GB, freeBytes: 17 * GB })).toBe(
      'space',
    );
    expect(cmSourceKeepRefusal({ ...base, totalBytes: 100 * GB, freeBytes: 18 * GB })).toBeNull();
  });

  it('自動削除のしきい値＋5ポイントを割るなら残さない（保存先と同じ置き場でも自動削除を早めない）', () => {
    // 4TBの10 %は400GB
    expect(cmSourceFreeFloor(4000 * GB, 5)).toBe(400 * GB);
    expect(cmSourceKeepRefusal({ ...base, freeBytes: 399 * GB })).toBe('space');
    expect(cmSourceKeepRefusal({ ...base, freeBytes: 400 * GB })).toBeNull();
    expect(cmSourceKeepRefusal({ ...base, minFreePercent: 20, freeBytes: 900 * GB })).toBe('space');
  });
});

describe('片づけで消すもの（docs/design/cm-detection.md §4.22の3〜5）', () => {
  const pick = (entries: CmSourceEntry[], over: { freeBytes?: number; needBytes?: number } = {}) =>
    pickCmSourcesToEvict({
      entries,
      nowMs: NOW,
      worker: 'server',
      freeBytes: over.freeBytes ?? 1000 * GB,
      totalBytes: 4000 * GB,
      ...(over.needBytes === undefined ? {} : { needBytes: over.needBytes }),
    });

  it('期限（6時間）を過ぎたもの、印のないもの（猶予のあと）、持ち主の記録が消えたものを消す', () => {
    const result = pick([
      entry('fresh'),
      entry('old', { marker: marker({ keptAtMs: NOW - CM_SOURCE_TTL_MS }) }),
      entry('partial', { marker: null, mtimeMs: NOW - CM_SOURCE_ORPHAN_GRACE_MS }),
      entry('partial-new', { marker: null, mtimeMs: NOW - 60_000 }),
      entry('released', { owner: null }),
      entry('taken', { owner: 'enc2' }),
      // 残してすぐは、記録がまだ書かれていないことがあるので消さない
      entry('just-kept', { owner: null, marker: marker({ keptAtMs: NOW - 60_000 }) }),
    ]);
    expect(result).toEqual([
      { key: 'old', reason: 'expired' },
      { key: 'partial', reason: 'orphan' },
      { key: 'released', reason: 'released' },
      { key: 'taken', reason: 'released' },
    ]);
  });

  it('空きが下限を割れば、録画の新しいもの（検出が最も後になるもの）から消す', () => {
    const entries = [
      entry('a', { marker: marker({ startTimeMs: NOW - 5 * 3_600_000 }) }),
      entry('b', { marker: marker({ startTimeMs: NOW - 4 * 3_600_000 }) }),
      entry('c', { marker: marker({ startTimeMs: NOW - 3 * 3_600_000 }) }),
    ];
    // 下限は400GB。395GBなら1本（7GB）消せば届く
    expect(pick(entries, { freeBytes: 395 * GB })).toEqual([{ key: 'c', reason: 'space' }]);
    expect(pick(entries, { freeBytes: 390 * GB })).toEqual([
      { key: 'c', reason: 'space' },
      { key: 'b', reason: 'space' },
    ]);
    expect(pick(entries)).toEqual([]);
    // 空けたい大きさを足す
    expect(pick(entries, { freeBytes: 400 * GB, needBytes: 7 * GB })).toEqual([
      { key: 'c', reason: 'space' },
    ]);
  });

  it('本数の上限を超えていれば、新しいものから上限まで消す', () => {
    const entries = Array.from({ length: CM_SOURCE_MAX_COUNT + 2 }, (_, i) =>
      entry(`r${i}`, { marker: marker({ startTimeMs: NOW - (10 - i) * 3_600_000 }) }),
    );
    expect(pick(entries)).toEqual([
      { key: `r${CM_SOURCE_MAX_COUNT + 1}`, reason: 'count' },
      { key: `r${CM_SOURCE_MAX_COUNT}`, reason: 'count' },
    ]);
  });
});
