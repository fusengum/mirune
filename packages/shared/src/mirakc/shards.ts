/**
 * 全録（mirakc A）のチューナー別のmirakcの一覧を作る純粋な部分。
 *
 * 全録用のチューナー1本ごとに、mirakcのプロセスを1つ立てる。チューナー別のmirakcの設定には、そのチューナー1本と、そのチューナーで
 * 録る局（同じ電波のまとまりの局）だけを書く。設定を変えたときは、中身が変わったチューナー別のmirakcだけを再起動する。
 * ブラウザ（設定画面の見積もり）からも読むので、Nodeの機能を使わない。
 *
 * @see docs/design/timeshift-hot-change.md §4.1
 * @module
 */
import { assignTuners } from '../domain/assign-tuners';
import { buildMirakcConfig, mirakcTunerName } from './config';
import { MirakcConfigError } from './errors';
import { type RingPlan, buildRingPlan, recorderName } from './ring-plan';
import type { MirakcSnapshot, ShardPort } from './snapshot';

/** チューナー別のmirakcの待ち受けのポートの範囲の下限（コンテナの中。40772は1プロセスの形のときのもの） */
export const SHARD_PORT_MIN = 40780;
/** チューナー別のmirakcの待ち受けのポートの範囲の上限（含む） */
export const SHARD_PORT_MAX = 40899;

/** mirakcのコンテナの中の、チューナー別のmirakcの状態ディレクトリの根（entrypointのSTATE_DIRの下） */
export const SHARD_STATE_ROOT = '/var/lib/mirakc/shards';

/**
 * チューナー別のmirakcの名前
 *
 * @param tunerId チューナーのID
 * @returns 名前（`t<チューナーのID>`）
 */
export const shardNameOf = (tunerId: number) => `t${tunerId}`;

/** 全録のチューナー別のmirakc1つ分 */
export interface TimeshiftShard {
  /** チューナー別のmirakcの名前（t<チューナーのid>）。状態ディレクトリの名前にもなる */
  name: string;
  /** チューナーのID */
  tunerId: number;
  /** mirakcの設定でのチューナーの名前 */
  tuner: string;
  /** コンテナの中の待ち受けのポート */
  port: number;
  /** このチューナー別のmirakcが受ける電波のまとまり */
  transportGroup: string;
  /** このチューナー別のmirakcで録る局。mirakcの録画器の名前（ch_<id>）とmirakcのサービスID */
  recorders: string[];
  mirakcServiceIds: number[];
  /** チューナー別のmirakcのconfig.yml */
  yaml: string;
  /** チューナー別のmirakcのリングの計画（entrypointがファイルを揃える） */
  ringPlan: RingPlan;
}

/** 全録のチューナー別のmirakcの一覧。config_revisions.shardsに保存する */
export interface TimeshiftLayout {
  version: 1;
  /** チューナーのidの順 */
  shards: TimeshiftShard[];
}

/**
 * チューナー別のmirakcごとのポートを決める。今のポートは変えず、新しいチューナー別のmirakcには空いているいちばん小さいポートを渡す
 *
 * @param tunerIds 全録用のチューナーのID
 * @param previous 今のポート
 * @returns チューナーのIDごとのポート
 * @throws {@link MirakcConfigError} ポートの範囲を使い切ったとき
 */
function assignPorts(
  tunerIds: readonly number[],
  previous: readonly ShardPort[],
): Map<number, number> {
  const inRange = (port: number) => port >= SHARD_PORT_MIN && port <= SHARD_PORT_MAX;
  const ports = new Map<number, number>();
  const used = new Set<number>();
  const wanted = new Set(tunerIds);
  for (const { tunerId, port } of previous) {
    if (!wanted.has(tunerId) || ports.has(tunerId) || used.has(port) || !inRange(port)) continue;
    ports.set(tunerId, port);
    used.add(port);
  }
  let next = SHARD_PORT_MIN;
  for (const tunerId of tunerIds) {
    if (ports.has(tunerId)) continue;
    while (used.has(next)) next += 1;
    if (!inRange(next)) {
      throw new MirakcConfigError([
        `全録用のチューナーが多すぎる（全録できる電波は${SHARD_PORT_MAX - SHARD_PORT_MIN + 1}か所まで）`,
      ]);
    }
    ports.set(tunerId, next);
    used.add(next);
  }
  return ports;
}

/**
 * 全録のチューナー別のmirakcの一覧を作る。チューナーの割り当ては1つの設定（buildMirakcConfig）と同じ（今の割り当てを崩さない）。
 * 同じスナップショットなら同じ結果になる。
 *
 * @param snapshot 設定の元になるスナップショット
 * @returns チューナー別のmirakcの一覧
 * @throws {@link MirakcConfigError} 台数が足りないなど、設定を作れないとき（buildMirakcConfigと同じ）
 * @throws 割り当てたチューナーが見つからない、またはポートが決まっていないとき
 */
export function buildTimeshiftLayout(snapshot: MirakcSnapshot): TimeshiftLayout {
  // 1つの設定を作れるか（台数、録画先、受信コマンドなど）を先に確かめる。作れなければ同じ理由で投げる
  buildMirakcConfig('mirakc_a', snapshot);

  const timeshiftTuners = snapshot.tuners.filter((t) => t.role === 'timeshift');
  const channels = snapshot.channels.filter((c) => c.timeshiftEnabled);
  const { assignments } = assignTuners(channels, timeshiftTuners, snapshot.pinnedTuners ?? []);
  const sorted = [...assignments].sort((a, b) => a.tunerId - b.tunerId);
  const ports = assignPorts(
    sorted.map((a) => a.tunerId),
    snapshot.shardPorts ?? [],
  );

  const shards = sorted.map((assignment): TimeshiftShard => {
    const { tunerId, transportGroup } = assignment;
    const tuner = timeshiftTuners.find((t) => t.id === tunerId);
    const host = snapshot.hosts.find((h) => h.id === tuner?.hostId);
    if (tuner === undefined || host === undefined)
      throw new Error('割り当てたチューナーが見つからない');
    const port = ports.get(tunerId);
    if (port === undefined) throw new Error('チューナー別のmirakcのポートが決まっていない');
    const name = shardNameOf(tunerId);
    // チューナー別のmirakcの入力：このチューナーだけを全録用にし、この電波の局だけを全録する
    const sub: MirakcSnapshot = {
      ...snapshot,
      tuners: snapshot.tuners.map((t) =>
        t.id === tunerId || t.role !== 'timeshift' ? t : { ...t, role: 'unused' },
      ),
      channels: snapshot.channels.map((c) =>
        c.timeshiftEnabled && c.transportGroup !== transportGroup
          ? { ...c, timeshiftEnabled: false }
          : c,
      ),
      pinnedTuners: [{ transportGroup, tunerId }],
    };
    const ringPlan = buildRingPlan(sub);
    const mirakcServiceIds = ringPlan.entries.map((e) => e.mirakcServiceId);
    return {
      name,
      tunerId,
      tuner: mirakcTunerName(host, tuner),
      port,
      transportGroup,
      recorders: mirakcServiceIds.map(recorderName),
      mirakcServiceIds,
      yaml: buildMirakcConfig('mirakc_a', sub, {
        listen: `0.0.0.0:${port}`,
        epgCacheDir: `${SHARD_STATE_ROOT}/${name}/epg`,
      }),
      ringPlan,
    };
  });
  return { version: 1, shards };
}

/**
 * チューナー別のmirakcの一覧のポート（次の生成に渡す。snapshotのshardPorts）
 *
 * @param layout チューナー別のmirakcの一覧
 * @returns チューナーごとのポート
 */
export const shardPortsOf = (layout: TimeshiftLayout): ShardPort[] =>
  layout.shards.map((s) => ({ tunerId: s.tunerId, port: s.port }));

/**
 * チューナー別のmirakcの一覧の前後で、再起動するチューナー別のmirakcで録っていた局（mirakcのサービスID）を返す。
 * 前にあったチューナー別のmirakcのうち、なくなるものと、設定の中身が変わるものの局。
 * 新しく全録を始める局は含まない（途切れる録画がない）
 *
 * @param before 前の一覧。なければnull
 * @param after 後の一覧
 * @returns 途切れる局のmirakcのサービスID（昇順）
 */
export function interruptedServiceIds(
  before: TimeshiftLayout | null,
  after: TimeshiftLayout,
): number[] {
  if (before === null) return [];
  const afterByName = new Map(after.shards.map((s) => [s.name, s]));
  const ids = new Set<number>();
  for (const shard of before.shards) {
    if (afterByName.get(shard.name)?.yaml === shard.yaml) continue;
    for (const id of shard.mirakcServiceIds) ids.add(id);
  }
  return [...ids].sort((a, b) => a - b);
}

/**
 * チューナー別のmirakcの一覧をDB（config_revisions.shards）から読む
 *
 * @param value config_revisions.shardsの値
 * @returns 一覧。形が合わなければnull
 */
export function parseTimeshiftLayout(value: unknown): TimeshiftLayout | null {
  if (value === null || typeof value !== 'object') return null;
  const layout = value as Partial<TimeshiftLayout>;
  if (layout.version !== 1 || !Array.isArray(layout.shards)) return null;
  const ok = layout.shards.every(
    (s) =>
      typeof s === 'object' &&
      typeof s.name === 'string' &&
      typeof s.tunerId === 'number' &&
      typeof s.port === 'number' &&
      typeof s.yaml === 'string' &&
      Array.isArray(s.mirakcServiceIds),
  );
  return ok ? (layout as TimeshiftLayout) : null;
}
