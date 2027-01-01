import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '@mirune/shared/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadServerTunerPc, refreshTunerPcVersions } from './tuner-pc-version';

const store = vi.hoisted((): { value: Record<string, unknown>; writes: number } => ({
  value: {},
  writes: 0,
}));
vi.mock('@mirune/shared/db', () => ({
  readSetting: () => Promise.resolve(store.value),
  writeSetting: (_db: unknown, _key: string, value: Record<string, unknown>) => {
    store.value = value;
    store.writes += 1;
    return Promise.resolve();
  },
}));

const OLD = 'a'.repeat(64);
const NEW = 'b'.repeat(64);
const server = { hash: NEW, version: '0.12.0' };
const deps = { db: {} as Database };
const hosts = [
  { id: 1, kind: 'local', baseUrl: null },
  { id: 2, kind: 'mirakc', baseUrl: 'http://192.0.2.2:40772' },
  { id: 3, kind: 'mirakurun', baseUrl: 'http://192.0.2.3:40772' },
];

describe('refreshTunerPcVersions', () => {
  beforeEach(() => {
    store.value = {};
    store.writes = 0;
  });

  it('指紋が違うマシンに更新の要否を記録し、公開していないマシンは記録しない', async () => {
    const read = vi.fn().mockResolvedValue({ version: '0.11.0', tunerPcHash: OLD });
    await refreshTunerPcVersions(deps, hosts, new Set([1, 2, 3]), server, read);
    expect(store.value).toEqual({
      '2': { version: '0.11.0', tunerPcHash: OLD, needsUpdate: true },
    });
    // Mirakurunには問い合わせない
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('応答しないマシンは前回の内容を残し、本体の更新に合わせて要否を判定し直す', async () => {
    store.value = { '2': { version: '0.12.0', tunerPcHash: NEW, needsUpdate: false } };
    await refreshTunerPcVersions(deps, hosts, new Set(), { hash: OLD, version: '0.13.0' }, vi.fn());
    expect(store.value).toEqual({
      '2': { version: '0.12.0', tunerPcHash: NEW, needsUpdate: true },
    });
  });

  it('公開しなくなったマシンと削除したマシンは削除し、変化がなければ書かない', async () => {
    store.value = {
      '2': { version: '0.11.0', tunerPcHash: OLD, needsUpdate: true },
      '9': { version: '0.11.0', tunerPcHash: OLD, needsUpdate: true },
    };
    const read = vi.fn().mockResolvedValue(null);
    await refreshTunerPcVersions(deps, hosts, new Set([2]), server, read);
    expect(store.value).toEqual({});
    await refreshTunerPcVersions(deps, hosts, new Set([2]), server, read);
    expect(store.writes).toBe(1);
  });
});

describe('loadServerTunerPc', () => {
  it('buildのときのファイルを読み、なければ空', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirune-tuner-hash-'));
    writeFileSync(join(dir, 'hash'), `${NEW}\n`);
    const env = { MIRUNE_TUNER_PC_HASH_FILE: join(dir, 'hash'), MIRUNE_VERSION: '0.12.0' };
    expect(await loadServerTunerPc(env)).toEqual(server);
    rmSync(dir, { recursive: true });
    expect(await loadServerTunerPc(env)).toEqual({ hash: '', version: '0.12.0' });
  });
});
