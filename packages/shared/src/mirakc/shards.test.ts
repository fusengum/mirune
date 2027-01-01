import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { buildMirakcConfig } from './config';
import { MirakcConfigError } from './errors';
import { pattern1, pattern6 } from './fixtures';
import { pinnedTunersFromConfig } from './pinned-tuners';
import { planRevisions } from './revision-plan';
import {
  SHARD_PORT_MAX,
  SHARD_PORT_MIN,
  type TimeshiftLayout,
  buildTimeshiftLayout,
  interruptedServiceIds,
  parseTimeshiftLayout,
  shardPortsOf,
} from './shards';
import type { MirakcSnapshot } from './snapshot';

interface ShardConfig {
  server: { addrs: { http: string }[] };
  epg: { 'cache-dir': string };
  tuners: { name: string }[];
  channels: { channel: string }[];
  filters?: unknown;
  timeshift: { recorders: Record<string, { 'service-id': number; uses: { tuner: string } }> };
}

const configOf = (yaml: string) => parse(yaml) as ShardConfig;

/** 動いている一覧を引き継いだ（今の割り当てとポートを持つ）スナップショット */
function running(snapshot: MirakcSnapshot): { snapshot: MirakcSnapshot; layout: TimeshiftLayout } {
  const layout = buildTimeshiftLayout(snapshot);
  const pinned = pinnedTunersFromConfig(buildMirakcConfig('mirakc_a', snapshot), snapshot);
  return {
    snapshot: { ...snapshot, pinnedTuners: pinned, shardPorts: shardPortsOf(layout) },
    layout,
  };
}

const serviceIdOf = (snapshot: MirakcSnapshot, name: string) => {
  const found = snapshot.channels.find((c) => c.name === name);
  if (found === undefined) throw new Error(`fixture：${name}`);
  return found.mirakcServiceId;
};

describe('buildTimeshiftLayout（全録のチューナー別のmirakc。docs/design/timeshift-hot-change.md §4.1）', () => {
  it('全録用のチューナー1本ごとにチューナー別のmirakcを作り、その電波の局だけを書く', () => {
    const snapshot = pattern6();
    const layout = buildTimeshiftLayout(snapshot);
    // 地デジ2つの電波と、BSの1つの電波（2局）
    expect(layout.shards.map((s) => [s.name, s.transportGroup, s.recorders.length])).toEqual([
      ['t1', 'GR25', 1],
      ['t2', 'GR27', 1],
      ['t3', 'BSBS15_0', 2],
    ]);
    for (const shard of layout.shards) {
      const config = configOf(shard.yaml);
      expect(config.server.addrs).toEqual([{ http: `0.0.0.0:${shard.port}` }]);
      expect(config.epg['cache-dir']).toBe(`/var/lib/mirakc/shards/${shard.name}/epg`);
      expect(config.tuners.map((t) => t.name)).toEqual([shard.tuner]);
      expect(config.channels).toHaveLength(1);
      const recorders = Object.values(config.timeshift.recorders);
      expect(recorders.map((r) => r['service-id']).sort()).toEqual(
        [...shard.mirakcServiceIds].sort(),
      );
      expect(new Set(recorders.map((r) => r.uses.tuner))).toEqual(new Set([shard.tuner]));
      expect(shard.ringPlan.entries.map((e) => e.recorder)).toEqual(shard.recorders);
    }
  });

  it('チューナー別のmirakcの割り当ては1つの設定と同じ', () => {
    const snapshot = pattern6();
    const single = configOf(buildMirakcConfig('mirakc_a', snapshot));
    const tunerOfService = new Map(
      Object.values(single.timeshift.recorders).map((r) => [r['service-id'], r.uses.tuner]),
    );
    for (const shard of buildTimeshiftLayout(snapshot).shards) {
      for (const id of shard.mirakcServiceIds) expect(tunerOfService.get(id)).toBe(shard.tuner);
    }
  });

  it('復号のフィルターはチューナー別のmirakcが受け持つチューナーで決める（ネットワーク越しで上流が復号するなら付けない）', () => {
    const snapshot: MirakcSnapshot = {
      ...pattern6(),
      options: { remoteTunerPriority: 0, upstreamDecoded: true },
    };
    const layout = buildTimeshiftLayout(snapshot);
    const local = layout.shards.find((s) => s.tunerId === 1);
    const remote = layout.shards.find((s) => s.tunerId === 3);
    expect(configOf(local?.yaml ?? '').filters).toBeDefined();
    expect(configOf(remote?.yaml ?? '').filters).toBeUndefined();
  });

  it('ポートは範囲の小さい順に渡し、今のポートは変えない', () => {
    const first = buildTimeshiftLayout(pattern6());
    expect(first.shards.map((s) => s.port)).toEqual([
      SHARD_PORT_MIN,
      SHARD_PORT_MIN + 1,
      SHARD_PORT_MIN + 2,
    ]);
    // t1の局を外すと、t2・t3のポートはそのまま。次にt1を使うときは空いた最小のポート
    const base = pattern6();
    const { snapshot } = running(base);
    const without: MirakcSnapshot = {
      ...snapshot,
      channels: snapshot.channels.map((c) =>
        c.transportGroup === 'GR25' ? { ...c, timeshiftEnabled: false } : c,
      ),
    };
    const second = buildTimeshiftLayout(without);
    expect(second.shards.map((s) => [s.name, s.port])).toEqual([
      ['t2', SHARD_PORT_MIN + 1],
      ['t3', SHARD_PORT_MIN + 2],
    ]);
  });

  it('チューナー別のmirakcが範囲より多いと設定を作らない', () => {
    const base = pattern1();
    const template = base.channels[0];
    if (template === undefined) throw new Error('fixture');
    const count = SHARD_PORT_MAX - SHARD_PORT_MIN + 2;
    const snapshot: MirakcSnapshot = {
      ...base,
      tuners: [
        ...Array.from({ length: count }, (_, i): MirakcSnapshot['tuners'][number] => ({
          id: 100 + i,
          hostId: 1,
          name: `t${i}`,
          band: 'gr',
          role: 'timeshift',
          command: `recdvb --dev ${i} {{{channel}}} {{{duration}}} -`,
          sortOrder: i,
        })),
        ...base.tuners.filter((t) => t.role === 'reserve'),
      ],
      channels: Array.from({ length: count }, (_, i) => ({
        ...template,
        id: 1000 + i,
        serviceId: 2000 + i,
        mirakcServiceId: 9_000_000 + i,
        name: `局${i}`,
        channel: String(13 + i),
        transportGroup: `GR${13 + i}`,
        timeshiftEnabled: true,
      })),
    };
    expect(() => buildTimeshiftLayout(snapshot)).toThrow(MirakcConfigError);
  });

  it('同じ入力なら同じ結果', () => {
    expect(buildTimeshiftLayout(pattern6())).toEqual(buildTimeshiftLayout(pattern6()));
  });
});

describe('interruptedServiceIds（反映で途切れる局）', () => {
  it('局を足しても、ほかのチューナー別のmirakcは変わらない（途切れる局がない）', () => {
    // pattern1：NHK総合と日テレを全録、予備のpt3-t4を全録用にしてテレ朝を足す
    const { snapshot, layout } = running(pattern1());
    const after: MirakcSnapshot = {
      ...snapshot,
      tuners: snapshot.tuners.map((t) => (t.id === 4 ? { ...t, role: 'timeshift' } : t)),
      channels: snapshot.channels.map((c) =>
        c.name === 'テレ朝' ? { ...c, timeshiftEnabled: true } : c,
      ),
    };
    const next = buildTimeshiftLayout(after);
    expect(next.shards).toHaveLength(3);
    for (const shard of layout.shards) {
      expect(next.shards.find((s) => s.name === shard.name)?.yaml).toBe(shard.yaml);
    }
    expect(interruptedServiceIds(layout, next)).toEqual([]);
  });

  it('残す日数を変えた局のチューナー別のmirakcだけが変わる', () => {
    const { snapshot, layout } = running(pattern6());
    const target = serviceIdOf(snapshot, 'NHK総合');
    const after: MirakcSnapshot = {
      ...snapshot,
      channels: snapshot.channels.map((c) =>
        c.mirakcServiceId === target ? { ...c, ringDays: 1 } : c,
      ),
    };
    expect(interruptedServiceIds(layout, buildTimeshiftLayout(after))).toEqual([target]);
  });

  it('局を外すと、同じ電波のほかの局が途切れる。最後の局なら途切れる局はない', () => {
    const { snapshot, layout } = running(pattern6());
    const bsp = serviceIdOf(snapshot, 'NHK BSプレミアム');
    const bs = serviceIdOf(snapshot, 'NHK BS');
    const withoutBsp: MirakcSnapshot = {
      ...snapshot,
      channels: snapshot.channels.map((c) =>
        c.mirakcServiceId === bsp ? { ...c, timeshiftEnabled: false } : c,
      ),
    };
    // 前のチューナー別のmirakcの局（外した局も含む）が対象。外した局は録画をやめるので、画面では「途切れる」に数えない（呼び出し側）
    expect(interruptedServiceIds(layout, buildTimeshiftLayout(withoutBsp))).toEqual(
      [bs, bsp].sort((a, b) => a - b),
    );
    const nhk = serviceIdOf(snapshot, 'NHK総合');
    const withoutNhk: MirakcSnapshot = {
      ...snapshot,
      channels: snapshot.channels.map((c) =>
        c.mirakcServiceId === nhk ? { ...c, timeshiftEnabled: false } : c,
      ),
    };
    expect(interruptedServiceIds(layout, buildTimeshiftLayout(withoutNhk))).toEqual([nhk]);
  });

  it('全チューナー別のmirakcに効く項目（復号のしかた）は全局が途切れる', () => {
    const { snapshot, layout } = running(pattern6());
    const after: MirakcSnapshot = {
      ...snapshot,
      options: { ...snapshot.options, upstreamDecoded: true },
    };
    // ローカルのチューナー（t1）は復号のフィルターが残るので変わらない。ネットワーク越しのチューナー別のmirakcが変わる
    const changed = interruptedServiceIds(layout, buildTimeshiftLayout(after));
    const remote = layout.shards.filter((s) => s.tunerId !== 1).flatMap((s) => s.mirakcServiceIds);
    expect(changed).toEqual([...remote].sort((a, b) => a - b));
  });

  it('前の一覧がなければ途切れる局は出さない（初めてのチューナー別のmirakcの形。移行はこの外で扱う）', () => {
    expect(interruptedServiceIds(null, buildTimeshiftLayout(pattern6()))).toEqual([]);
  });
});

describe('parseTimeshiftLayout', () => {
  it('作った一覧はそのまま読め、形の合わない値はnull', () => {
    const layout = buildTimeshiftLayout(pattern6());
    expect(parseTimeshiftLayout(JSON.parse(JSON.stringify(layout)))).toEqual(layout);
    expect(parseTimeshiftLayout(null)).toBeNull();
    expect(parseTimeshiftLayout({ version: 2, shards: [] })).toBeNull();
    expect(parseTimeshiftLayout({ version: 1, shards: [{ name: 't1' }] })).toBeNull();
  });
});

describe('planRevisions のチューナー別のmirakc（版に入れる一覧と、途切れる局）', () => {
  const deployment = { pattern: 1, manageMirakcB: true };

  it('Aの版にチューナー別のmirakcの一覧を付け、途切れる局の名前を返す。外す局は含めない', () => {
    const { snapshot } = running(pattern6());
    const after: MirakcSnapshot = {
      ...snapshot,
      channels: snapshot.channels.map((c) =>
        c.name === 'NHK総合'
          ? { ...c, ringDays: 1 }
          : c.name === 'NHK BSプレミアム'
            ? { ...c, timeshiftEnabled: false }
            : c,
      ),
    };
    const plan = planRevisions(snapshot, after, deployment);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const a = plan.revisions.find((r) => r.target === 'mirakc_a');
    expect(a?.shards).toEqual(buildTimeshiftLayout(after));
    expect(plan.revisions.find((r) => r.target === 'mirakc_b')?.shards ?? null).toBeNull();
    // NHK総合（日数）と、BSの同じ電波に残るNHK BS。外したNHK BSプレミアムは数えない。日テレは途切れない
    expect([...plan.interruptedTimeshift].sort()).toEqual(['NHK BS', 'NHK総合'].sort());
  });

  it('Aが変わらなければ途切れる局はない', () => {
    const { snapshot } = running(pattern6());
    const plan = planRevisions(snapshot, snapshot, deployment);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.interruptedTimeshift).toEqual([]);
  });
});
