import { eq, ne } from 'drizzle-orm';
import { redisKeys } from '@mirune/shared/queue';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  channels,
  configRevisions,
  notifications,
  storages,
  readSetting,
  tunerHosts,
  tuners,
  writeSetting,
} from '@mirune/shared/db';
import { type World, startWorld } from '../../testing/world';
import { settleTunerRoles } from './tuner-roles-settle';

/*
 * 空いたチューナーを予約・視聴用へ戻す（メンテナンス時刻の処理。docs/design/settings-rethink.md §6.3）。
 * 用途が「自動」で、チューナー別のmirakcの形で、予約録画と視聴もMiruneで行う構成のみ戻す。
 */

let world: World;

beforeAll(async () => {
  world = await startWorld();
}, 240_000);

afterAll(async () => {
  await world.stop();
}, 60_000);

/** 地デジ3台（全録用）と、全録する局1つ */
async function seedThreeTuners(): Promise<void> {
  const [host] = await world.db
    .insert(tunerHosts)
    .values({ name: 'local', kind: 'local' })
    .returning();
  if (host === undefined) throw new Error('host');
  await world.db.insert(tuners).values(
    [1, 2, 3].map((n) => ({
      hostId: host.id,
      name: `t${n}`,
      band: 'gr' as const,
      role: 'timeshift' as const,
      command: `recdvb --dev ${n} {{{channel}}} {{{duration}}} -`,
      sortOrder: n,
    })),
  );
  const [ring] = await world.db
    .insert(storages)
    .values({ name: 'ring', kind: 'ring', path: '/srv/mirune/ring/hdd0', totalBytes: 3e12 })
    .returning();
  await world.db.insert(channels).values({
    ringStorageId: ring?.id ?? null,
    networkId: 32736,
    serviceId: 1024,
    mirakcServiceId: 3273601024,
    name: 'NHK総合１',
    type: 'GR',
    channel: '27',
    transportGroup: 'GR27',
    timeshiftEnabled: true,
    ringDays: '2',
    sortOrder: 1,
  });
}

const roles = async () =>
  (await world.db.select().from(tuners).orderBy(tuners.sortOrder)).map((t) => t.role);

beforeEach(async () => {
  await world.reset();
  await world.db.delete(configRevisions);
  await world.db.delete(channels);
  await world.db.delete(storages);
  await world.db.delete(tuners);
  await world.db.delete(tunerHosts);
});

describe('settleTunerRoles', () => {
  it('手動のままなら何もしない', async () => {
    await seedThreeTuners();
    await writeSetting(world.db, 'tuners.role_mode', 'manual');
    expect(await settleTunerRoles(world.deps())).toEqual({ status: 'skipped', reason: 'manual' });
    expect(await roles()).toEqual(['timeshift', 'timeshift', 'timeshift']);
  });

  it('1つの形のままの環境は戻さない', async () => {
    await seedThreeTuners();
    await writeSetting(world.db, 'tuners.role_mode', 'auto');
    await writeSetting(world.db, 'mirakc.timeshift_layout', 'single');
    expect(await settleTunerRoles(world.deps())).toEqual({
      status: 'skipped',
      reason: 'not_shards',
    });
    expect(await roles()).toEqual(['timeshift', 'timeshift', 'timeshift']);
  });

  it('予約・視聴の仕組みを準備しない構成は戻さない（全録用のまま空ける）', async () => {
    await seedThreeTuners();
    await writeSetting(world.db, 'tuners.role_mode', 'auto');
    await writeSetting(world.db, 'mirakc.timeshift_layout', 'shards');
    await writeSetting(world.db, 'deployment.manage_mirakc_b', false);
    expect(await settleTunerRoles(world.deps())).toEqual({
      status: 'skipped',
      reason: 'no_reserve',
    });
    expect(await roles()).toEqual(['timeshift', 'timeshift', 'timeshift']);
  });

  it('自動・チューナー別・予約も準備：使っていない全録用を予約・視聴用に戻し、予約・視聴の版をすぐ反映の予定で作る。2回目は何もしない', async () => {
    await seedThreeTuners();
    await writeSetting(world.db, 'tuners.role_mode', 'auto');
    await writeSetting(world.db, 'mirakc.timeshift_layout', 'shards');
    await writeSetting(world.db, 'deployment.manage_mirakc_b', true);
    await writeSetting(world.db, 'deployment.pattern', 1);
    const first = await settleTunerRoles(world.deps());
    expect(first).toMatchObject({ status: 'settled', released: 2 });
    expect(await roles()).toEqual(['timeshift', 'reserve', 'reserve']);
    const revisions = await world.db.select().from(configRevisions);
    expect(revisions.length).toBeGreaterThan(0);
    expect(revisions.every((r) => r.applyMode === 'now' && r.status === 'pending')).toBe(true);
    expect(await settleTunerRoles(world.deps())).toEqual({ status: 'unchanged' });
    expect(await readSetting(world.db, 'tuners.role_mode')).toBe('auto');
    const [t1] = await world.db.select().from(tuners).where(eq(tuners.name, 't1'));
    expect(t1?.role).toBe('timeshift');
  });

  const prepareAuto = async () => {
    await writeSetting(world.db, 'tuners.role_mode', 'auto');
    await writeSetting(world.db, 'mirakc.timeshift_layout', 'shards');
    await writeSetting(world.db, 'deployment.manage_mirakc_b', true);
    await writeSetting(world.db, 'deployment.pattern', 1);
    await world.redis.del(redisKeys.tunerSettleFailures);
  };

  it('全録する局が0でも、全録用を1台残して戻せる（全録用が0台にならず、設定を作れる）', async () => {
    await seedThreeTuners();
    await world.db.update(channels).set({ timeshiftEnabled: false });
    await prepareAuto();
    const outcome = await settleTunerRoles(world.deps());
    expect(outcome).toMatchObject({ status: 'settled', released: 2 });
    expect(await roles()).toEqual(['timeshift', 'reserve', 'reserve']);
    expect(await settleTunerRoles(world.deps())).toEqual({ status: 'unchanged' });
  });

  it('チューナー1台を全録に使用し、予約・視聴用が0台の構成は、失敗にせず何も変えない', async () => {
    await seedThreeTuners();
    await world.db.delete(tuners).where(ne(tuners.name, 't1'));
    await prepareAuto();
    expect(await settleTunerRoles(world.deps())).toEqual({ status: 'unchanged' });
    expect(await roles()).toEqual(['timeshift']);
    expect(await world.db.select().from(configRevisions)).toHaveLength(0);
    expect(await world.redis.get(redisKeys.tunerSettleFailures)).toBeNull();
  });

  it('戻せない日が続いたら通知する（1日目は通知せず、2日目に通知。戻せた日に数を消す）', async () => {
    await seedThreeTuners();
    // 録画先がない局があると、設定を作れない
    await world.db.update(channels).set({ ringStorageId: null });
    await prepareAuto();
    expect(await settleTunerRoles(world.deps())).toMatchObject({ status: 'failed' });
    expect(await world.db.select().from(notifications)).toHaveLength(0);
    expect(await settleTunerRoles(world.deps())).toMatchObject({ status: 'failed' });
    const rows = await world.db.select().from(notifications);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dedupeKey).toBe('tuner_roles_settle_failed');
    expect(await roles()).toEqual(['timeshift', 'timeshift', 'timeshift']);
    // 直ると数を消す
    const [ring] = await world.db.select().from(storages);
    await world.db.update(channels).set({ ringStorageId: ring?.id ?? null });
    expect(await settleTunerRoles(world.deps())).toMatchObject({ status: 'settled' });
    expect(await world.redis.get(redisKeys.tunerSettleFailures)).toBeNull();
  });

  it('反映のジョブを積めなかった版は、ジョブを失敗にし、次の回に積み直す', async () => {
    await seedThreeTuners();
    await prepareAuto();
    const deps = world.deps();
    const original = deps.queues.mirakcConfig.add.bind(deps.queues.mirakcConfig);
    let broken = true;
    deps.queues.mirakcConfig.add = ((...args: Parameters<typeof original>) =>
      broken ? Promise.reject(new Error('redis down')) : original(...args)) as typeof original;
    await expect(settleTunerRoles(deps)).rejects.toThrow('積めなかった');
    const pending = await world.db.select().from(configRevisions);
    expect(pending.every((r) => r.status === 'pending')).toBe(true);
    expect(
      await deps.queues.mirakcConfig.getJob(`mirakc-config-${pending[0]?.id ?? 0}`),
    ).toBeUndefined();

    // 次の回：用途はもう変わっているが、積めていない版を積み直す
    broken = false;
    expect(await settleTunerRoles(deps)).toEqual({ status: 'unchanged' });
    for (const revision of pending) {
      expect(await deps.queues.mirakcConfig.getJob(`mirakc-config-${revision.id}`)).toBeDefined();
    }
  });
});
