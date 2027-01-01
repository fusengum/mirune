/**
 * 反映した全録の設定から、電波のまとまりに割り当てたチューナーを読む。
 *
 * @see docs/design/timeshift-hot-change.md §4.2
 * @module
 */
import { parse } from 'yaml';
import type { PinnedTuner } from '../domain';
import { mirakcTunerName } from './config';
import type { SnapshotChannel, SnapshotHost, SnapshotTuner } from './snapshot';

/**
 * 反映した全録（mirakc A）の設定から、今の割り当て（電波のまとまり → チューナー）を読む
 *
 * 設定の`timeshift.recorders`の`service-id`と`uses.tuner`を、今の局とチューナーに引き当てる。
 * 引き当てられないもの（消したチューナー、全録をやめた局）と、読めない設定は飛ばす。
 *
 * @param yaml 反映した設定の文字列
 * @param snapshot 引き当てに使う今のマシン・チューナー・局
 * @returns 電波のまとまりごとの割り当て。読めなければ空
 */
export function pinnedTunersFromConfig(
  yaml: string,
  snapshot: {
    hosts: readonly Pick<SnapshotHost, 'id' | 'name'>[];
    tuners: readonly Pick<SnapshotTuner, 'id' | 'hostId' | 'name'>[];
    channels: readonly Pick<SnapshotChannel, 'mirakcServiceId' | 'transportGroup'>[];
  },
): PinnedTuner[] {
  let config: unknown;
  try {
    config = parse(yaml);
  } catch {
    return [];
  }
  const recorders = (config as { timeshift?: { recorders?: unknown } } | null)?.timeshift
    ?.recorders;
  if (recorders === null || typeof recorders !== 'object') return [];

  const hostById = new Map(snapshot.hosts.map((h) => [h.id, h]));
  const tunerIdByName = new Map<string, number>();
  for (const tuner of snapshot.tuners) {
    const host = hostById.get(tuner.hostId);
    if (host !== undefined) tunerIdByName.set(mirakcTunerName(host, tuner), tuner.id);
  }
  const groupByService = new Map(
    snapshot.channels.map((c) => [c.mirakcServiceId, c.transportGroup]),
  );

  const pinned = new Map<string, number>();
  for (const recorder of Object.values(recorders as Record<string, unknown>)) {
    const entry = recorder as { 'service-id'?: unknown; uses?: { tuner?: unknown } } | null;
    const serviceId = entry?.['service-id'];
    const name = entry?.uses?.tuner;
    if (typeof serviceId !== 'number' || typeof name !== 'string') continue;
    const group = groupByService.get(serviceId);
    const tunerId = tunerIdByName.get(name);
    if (group === undefined || tunerId === undefined || pinned.has(group)) continue;
    pinned.set(group, tunerId);
  }
  return [...pinned].map(([transportGroup, tunerId]) => ({ transportGroup, tunerId }));
}
