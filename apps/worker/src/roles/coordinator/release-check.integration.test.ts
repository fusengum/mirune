import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readSetting } from '@mirune/shared/db';
import { ReleaseError, type ReleaseSource } from '@mirune/shared/release';
import { type World, startWorld } from '../../testing/world';
import { type ReleaseCheck, createReleaseSchedule, runReleaseCheck } from './release-check';

/*
 * 新しいバージョンの確認（coordinator）：結果を書く、失敗で前の内容を残す、取得元がなければジョブを登録しない。
 * 取得元は作り物で、外へは通信しない。
 */

let world: World;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

beforeEach(async () => {
  await world.reset();
});

const source: ReleaseSource = {
  latest: () =>
    Promise.resolve({
      version: '0.12.0',
      tag: 'v0.12.0',
      publishedAt: '2026-12-30T00:00:00Z',
      notes: 'x'.repeat(9_000),
      pageUrl: null,
      assets: [],
    }),
  manifest: () =>
    Promise.resolve({
      version: '0.12.0',
      tag: 'v0.12.0',
      minUpdateFrom: '0.11.0',
      hashes: { mirakc: 'a', tunerPc: 'b', windowsHost: 'c' },
      beforeUpdate: '',
    }),
};
const failing: ReleaseSource = {
  latest: () => Promise.reject(new ReleaseError('auth', 401)),
  manifest: () => Promise.reject(new ReleaseError('auth', 401)),
};
const check: ReleaseCheck = { state: { provider: 'github', id: 'one' }, source };
const schedulers = async (deps: ReturnType<World['deps']>) =>
  (await deps.queues.release.getJobSchedulers()).map((s) => ({ key: s.key, every: s.every }));

describe('runReleaseCheck', () => {
  it('結果を書き、失敗したら理由を書いて前の内容を残す', async () => {
    const deps = world.deps();
    await runReleaseCheck(deps, source);
    const ok = await readSetting(deps.db, 'release.latest');
    expect(ok).toMatchObject({ ok: true, error: null, version: '0.12.0' });
    expect(ok?.notes).toHaveLength(8_000);
    expect(ok?.manifest?.minUpdateFrom).toBe('0.11.0');

    await runReleaseCheck(deps, failing);
    expect(await readSetting(deps.db, 'release.latest')).toMatchObject({
      ok: false,
      error: 'auth',
      version: '0.12.0',
    });
  });
});

describe('定期のジョブ', () => {
  it('取得元があれば24時間ごとに登録し、外せば登録と結果を消す', async () => {
    const deps = world.deps();
    await createReleaseSchedule(deps, check).start();
    expect(await schedulers(deps)).toEqual([{ key: 'release-check', every: 86_400_000 }]);
    expect(await readSetting(deps.db, 'release.source')).toEqual(check.state);
    await runReleaseCheck(deps, source);

    await createReleaseSchedule(deps, undefined).start();
    expect(await schedulers(deps)).toEqual([]);
    expect(await readSetting(deps.db, 'release.source')).toBeNull();
    expect(await readSetting(deps.db, 'release.latest')).toBeNull();
  });

  it('取得元がなければ、何も登録しない', async () => {
    const deps = world.deps();
    await createReleaseSchedule(deps, undefined).start();
    expect(await schedulers(deps)).toEqual([]);
  });

  it('取得元が変われば、前の結果を使わない', async () => {
    const deps = world.deps();
    await createReleaseSchedule(deps, check).start();
    await runReleaseCheck(deps, source);
    await createReleaseSchedule(deps, {
      ...check,
      state: { provider: 'github', id: 'two' },
    }).start();
    expect(await readSetting(deps.db, 'release.latest')).toBeNull();
  });
});
