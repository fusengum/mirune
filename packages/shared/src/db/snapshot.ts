/**
 * DBの行から、mirakcの設定を作る入力（MirakcSnapshot）を読み出す。
 *
 * 全録（mirakc A）の割り当てなどは、直近の版（config_revisions）の設定から引き継ぐ。
 *
 * @see docs/design/timeshift-hot-change.md §4.2
 * @module
 */
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { PinnedTuner } from '../domain/assign-tuners';
import { hostDecodesUpstream } from '../domain/host-decode';
import { pinnedTunersFromConfig } from '../mirakc/pinned-tuners';
import { parseTimeshiftLayout, shardPortsOf } from '../mirakc/shards';
import { previousRingsOf } from '../mirakc/ring-plan';
import type {
  MirakcConfigOptions,
  MirakcSnapshot,
  PreviousRing,
  ShardPort,
} from '../mirakc/snapshot';
import type { Queryable } from './keep-copy';
import { channels, configRevisions, storages, tunerHosts, tuners } from './schema';

/**
 * 全録（mirakc A）の、動いている、または次に動く設定を読む。
 *
 * 反映待ち（pending）の版があればそれ、なければ直近に反映した版。反映待ちを先にするのは、割り当て直しの版が反映される前に
 * ほかの保存で取り消されても、その割り当てを引き継ぐため（あとの保存は前の版をsupersededにする）。
 * 失敗した版は使わない（entrypointが1つ前の設定へ戻すため）。
 *
 * @param db 問い合わせ先のDB
 * @returns 設定のYAMLとチューナー別のmirakcの一覧、全録の計画。まだ一度も版を作っていなければnull
 */
async function latestTimeshiftRevision(
  db: Queryable,
): Promise<{ yaml: string; shards: unknown; ringPlan: unknown } | null> {
  const [row] = await db
    .select({
      yaml: configRevisions.yaml,
      shards: configRevisions.shards,
      ringPlan: configRevisions.ringPlan,
    })
    .from(configRevisions)
    .where(
      and(
        eq(configRevisions.target, 'mirakc_a'),
        inArray(configRevisions.status, ['pending', 'applied']),
      ),
    )
    .orderBy(desc(configRevisions.id))
    .limit(1);
  return row ?? null;
}

/**
 * 今の全録のリングを読む。直近の版のリングの計画から読み、チャンクの大きさを引き継ぐのに使う。
 *
 * @param db 問い合わせ先のDB
 * @returns 今のリング。版がなければ空
 */
export async function loadPreviousRings(db: Queryable): Promise<PreviousRing[]> {
  const latest = await latestTimeshiftRevision(db);
  return previousRingsOf(latest?.ringPlan ?? null);
}

/**
 * 今のチューナー別のmirakcのポートを読む。直近の版の一覧から読む。
 *
 * @param db 問い合わせ先のDB
 * @returns ポートの一覧。版がなければ空
 */
export async function loadShardPorts(db: Queryable): Promise<ShardPort[]> {
  const latest = await latestTimeshiftRevision(db);
  const layout = parseTimeshiftLayout(latest?.shards ?? null);
  return layout === null ? [] : shardPortsOf(layout);
}

/**
 * 今の全録のチューナーの割り当てを、直近の版の設定から読む。
 *
 * 全録の設定を作るときと、割り当てを画面や通知に出すとき（`assignTuners`の第3引数）に使う。
 * 設定を作るのと同じ割り当てを出すため、どこでもこれを渡す。
 *
 * @see docs/design/timeshift-hot-change.md §4.2
 * @param db 問い合わせ先のDB
 * @returns 固定しているチューナーの割り当て。版がなければ空
 */
export async function loadPinnedTuners(db: Queryable): Promise<PinnedTuner[]> {
  const [latest, hostRows, tunerRows, channelRows] = await Promise.all([
    latestTimeshiftRevision(db),
    db.select({ id: tunerHosts.id, name: tunerHosts.name }).from(tunerHosts),
    db.select({ id: tuners.id, hostId: tuners.hostId, name: tuners.name }).from(tuners),
    db
      .select({
        mirakcServiceId: channels.mirakcServiceId,
        transportGroup: channels.transportGroup,
      })
      .from(channels),
  ]);
  if (latest === null) return [];
  return pinnedTunersFromConfig(latest.yaml, {
    hosts: hostRows,
    tuners: tunerRows,
    channels: channelRows,
  });
}

/**
 * DBの行を、mirakcの設定を作る入力（純粋関数に渡す形）にする。
 *
 * @param db 問い合わせ先のDB
 * @param options 設定を作るときのオプション
 * @returns チューナーのマシン、チューナー、局、保存先と、直近の版から引き継ぐ割り当て
 */
export async function loadMirakcSnapshot(
  db: Queryable,
  options: MirakcConfigOptions,
): Promise<MirakcSnapshot> {
  const [hostRows, tunerRows, channelRows, storageRows, latest] = await Promise.all([
    db.select().from(tunerHosts).orderBy(asc(tunerHosts.id)),
    db.select().from(tuners).orderBy(asc(tuners.sortOrder), asc(tuners.id)),
    db.select().from(channels).orderBy(asc(channels.sortOrder), asc(channels.id)),
    db.select().from(storages).orderBy(asc(storages.id)),
    latestTimeshiftRevision(db),
  ]);

  const snapshot: MirakcSnapshot = {
    hosts: hostRows.map((h) => ({
      id: h.id,
      name: h.name,
      kind: h.kind,
      baseUrl: h.baseUrl,
      yieldToOthers: h.yieldToOthers,
      upstreamDecoded: hostDecodesUpstream(h),
    })),
    tuners: tunerRows.map((t) => ({
      id: t.id,
      hostId: t.hostId,
      name: t.name,
      band: t.band,
      role: t.role,
      command: t.command,
      lnbPower: t.lnbPower,
      sortOrder: t.sortOrder,
    })),
    channels: channelRows.map((c) => ({
      id: c.id,
      networkId: c.networkId,
      serviceId: c.serviceId,
      mirakcServiceId: c.mirakcServiceId,
      name: c.name,
      type: c.type,
      channel: c.channel,
      transportGroup: c.transportGroup,
      sortOrder: c.sortOrder,
      timeshiftEnabled: c.timeshiftEnabled,
      ringDays: Number(c.ringDays),
      ringStorageId: c.ringStorageId,
      measuredGbPerHour: c.measuredGbPerHour === null ? null : Number(c.measuredGbPerHour),
    })),
    storages: storageRows.map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      path: s.path,
      enabled: s.enabled,
    })),
    options,
  };
  if (latest === null) return snapshot;
  const layout = parseTimeshiftLayout(latest.shards);
  return {
    ...snapshot,
    pinnedTuners: pinnedTunersFromConfig(latest.yaml, snapshot),
    previousRings: previousRingsOf(latest.ringPlan),
    ...(layout === null ? {} : { shardPorts: shardPortsOf(layout) }),
  };
}
