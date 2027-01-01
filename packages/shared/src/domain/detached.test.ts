import { describe, expect, it } from 'vitest';
import {
  type RingWaitFacts,
  UNDECODED_SOURCE_REASON,
  detachedExpiresAt,
  isDetachedExpired,
  orphanFileNames,
  parseOrphanName,
  ringWaitOf,
} from './index';

describe('parseOrphanName：orphan/ のファイル名', () => {
  it('ts-file、data-file、バックアップを読む', () => {
    expect(parseOrphanName('3273601024.ts.1794000000')).toEqual({
      serviceId: 3273601024,
      stampSec: 1794000000,
      kind: 'ts',
    });
    expect(parseOrphanName('3273601024.json.1794000000')).toMatchObject({ kind: 'data' });
    expect(parseOrphanName('3273601024.json.bak.1.1794000000')).toMatchObject({ kind: 'backup' });
    expect(parseOrphanName('3273601024.json.bak.2.1794000000')).toMatchObject({ kind: 'backup' });
  });

  it('有効なリング（時刻の印がない名前）や、別のファイルは読まない', () => {
    for (const name of [
      '3273601024.ts',
      '3273601024.json',
      '3273601024.json.bak.1',
      '3273601024.json.broken-20261107-010203',
      '3273601024.ts.partial',
      '3273601024.ts.1794',
      'ab.ts.1794000000',
      '../3273601024.ts.1794000000',
      '3273601024.ts.1794000000/x',
      '.3273601024.ts.1794000000',
      '',
    ]) {
      expect(parseOrphanName(name)).toBeNull();
    }
  });

  it('orphanFileNamesが作る名前は、そのまま読める', () => {
    const names = orphanFileNames(3273801040, 1794123456);
    expect(parseOrphanName(names.ts)).toMatchObject({ kind: 'ts', stampSec: 1794123456 });
    expect(parseOrphanName(names.data)).toMatchObject({ kind: 'data' });
    for (const backup of names.backups) {
      expect(parseOrphanName(backup)).toMatchObject({ kind: 'backup', serviceId: 3273801040 });
    }
  });
});

describe('detachedExpiresAt：外した局の放送画質を削除する時期', () => {
  const at = new Date('2026-11-07T10:00:00Z');

  it('外した時刻に、その局の放送画質の期間（日）を足す', () => {
    expect(detachedExpiresAt(at, 2).toISOString()).toBe('2026-11-09T10:00:00.000Z');
    expect(detachedExpiresAt(at, 0.5).toISOString()).toBe('2026-11-07T22:00:00.000Z');
  });

  it('ちょうどの時刻はまだ。過ぎたら期限切れ', () => {
    const expires = detachedExpiresAt(at, 2);
    expect(isDetachedExpired(expires, expires)).toBe(false);
    expect(isDetachedExpired(expires, new Date(expires.getTime() + 1))).toBe(true);
    expect(isDetachedExpired(expires, new Date(expires.getTime() - 1))).toBe(false);
  });
});

describe('ringWaitOf：外した局のリングを元にした、まだ済んでいない処理', () => {
  const NONE = { convert: false, copy: false };
  const CONVERT = { convert: true, copy: false };
  const COPY = { convert: false, copy: true };
  const base: RingWaitFacts = {
    convertStatus: 'ready',
    convertError: null,
    convertSkipReason: null,
    storeCopy: null,
    fallbackCopy: false,
    storeModeDr: false,
    keep: null,
  };

  it('変換の待ち・変換中（再試行を待つものは待ちに戻っている）は変換を待つ。完了・取り消し・削除済みは待たない', () => {
    for (const status of ['queued', 'extracting', 'encoding', 'verifying']) {
      expect(ringWaitOf({ ...base, convertStatus: status })).toEqual(CONVERT);
    }
    for (const status of ['ready', 'cancelled', 'expired', 'deleted']) {
      expect(ringWaitOf({ ...base, convertStatus: status })).toEqual(NONE);
    }
  });

  it('変換の行がなく、変換しない理由もなければ、変換するか決めるのを待つ。理由があれば待たない', () => {
    expect(ringWaitOf({ ...base, convertStatus: null })).toEqual(CONVERT);
    expect(
      ringWaitOf({ ...base, convertStatus: null, convertSkipReason: 'outside_hours' }),
    ).toEqual(NONE);
  });

  it('最後まで失敗した変換は、DRを代わりに残す印が付くまで待つ。暗号を解けていない録画は待たない', () => {
    const failed = { ...base, convertStatus: 'failed', convertError: '変換の検証に合格しなかった' };
    expect(ringWaitOf(failed)).toEqual(COPY);
    expect(ringWaitOf({ ...failed, convertError: `${UNDECODED_SOURCE_REASON}（1 / 2）` })).toEqual(
      NONE,
    );
    // 印が付いたあとは、コピーの状態で決まる
    expect(ringWaitOf({ ...failed, fallbackCopy: true, storeCopy: 'pending' })).toEqual(COPY);
    expect(ringWaitOf({ ...failed, fallbackCopy: true, storeCopy: 'copying' })).toEqual(COPY);
    expect(ringWaitOf({ ...failed, fallbackCopy: true, storeCopy: 'failed' })).toEqual(NONE);
    expect(ringWaitOf({ ...failed, fallbackCopy: true, storeCopy: 'missed' })).toEqual(NONE);
  });

  it('変換を待ちながら、残した番組のコピーも待つ（期間で消すときはコピーだけを待つため、両方を返す）', () => {
    expect(
      ringWaitOf({
        ...base,
        convertStatus: 'queued',
        keep: { keepBroadcast: true, broadcastCopy: 'pending' },
      }),
    ).toEqual({ convert: true, copy: true });
  });

  it('残した番組のDRのコピーが待ち・進行中なら待つ。済んだ・失敗したものは待たない', () => {
    expect(
      ringWaitOf({ ...base, keep: { keepBroadcast: true, broadcastCopy: 'pending' } }),
    ).toEqual(COPY);
    expect(
      ringWaitOf({ ...base, keep: { keepBroadcast: true, broadcastCopy: 'copying' } }),
    ).toEqual(COPY);
    expect(ringWaitOf({ ...base, keep: { keepBroadcast: true, broadcastCopy: 'failed' } })).toEqual(
      NONE,
    );
    // 残した番組の代わりのDRは、残した番組の道が扱う
    expect(
      ringWaitOf({
        ...base,
        convertStatus: 'failed',
        fallbackCopy: true,
        storeCopy: 'pending',
        keep: { keepBroadcast: true, broadcastCopy: 'failed' },
      }),
    ).toEqual(NONE);
  });

  it('DRのまま残す設定のコピーは、設定がDRのままで、残していない番組・変換の行がないものだけ待つ', () => {
    const store = {
      ...base,
      convertStatus: null,
      convertSkipReason: 'dr_store',
      storeModeDr: true,
    };
    expect(ringWaitOf(store)).toEqual(COPY);
    expect(ringWaitOf({ ...store, storeCopy: 'copying' })).toEqual(COPY);
    expect(ringWaitOf({ ...store, storeCopy: 'failed' })).toEqual(NONE);
    expect(ringWaitOf({ ...store, storeModeDr: false })).toEqual(NONE);
    // 進行中のコピーは、設定を変えても最後まで待つ
    expect(ringWaitOf({ ...store, storeModeDr: false, storeCopy: 'copying' })).toEqual(COPY);
    expect(ringWaitOf({ ...store, keep: { keepBroadcast: false, broadcastCopy: null } })).toEqual(
      NONE,
    );
  });
});
