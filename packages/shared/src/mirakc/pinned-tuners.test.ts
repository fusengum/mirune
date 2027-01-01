import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { buildMirakcConfig } from './config';
import { pattern1, pattern6 } from './fixtures';
import { pinnedTunersFromConfig } from './pinned-tuners';
import { planRevisions } from './revision-plan';
import type { MirakcSnapshot } from './snapshot';

const deployment = { pattern: 1, manageMirakcB: true };

/** 設定の録画器ごとのチューナー（service-id → uses.tuner） */
function tunersOf(yaml: string): Record<number, string> {
  const config = parse(yaml) as {
    timeshift: { recorders: Record<string, { 'service-id': number; uses: { tuner: string } }> };
  };
  return Object.fromEntries(
    Object.values(config.timeshift.recorders).map((r) => [r['service-id'], r.uses.tuner]),
  );
}

/** 動いている設定から今の割り当てを読んだスナップショット */
const pinnedBy = (snapshot: MirakcSnapshot, yaml: string): MirakcSnapshot => ({
  ...snapshot,
  pinnedTuners: pinnedTunersFromConfig(yaml, snapshot),
});

const serviceIdOf = (snapshot: MirakcSnapshot, name: string) => {
  const found = snapshot.channels.find((c) => c.name === name);
  if (found === undefined) throw new Error(`fixture：${name}`);
  return found.mirakcServiceId;
};

describe('pinnedTunersFromConfig（反映した設定から今の割り当てを読む）', () => {
  it('設定の録画器を、電波のまとまりとチューナーのidに引き当てる', () => {
    const snapshot = pattern6();
    const yaml = buildMirakcConfig('mirakc_a', snapshot);
    const pinned = pinnedTunersFromConfig(yaml, snapshot);
    // 同じ電波（BS15_0）の2局は1件にまとまる
    expect(pinned).toHaveLength(3);
    const names = Object.values(tunersOf(yaml));
    for (const p of pinned) {
      const tuner = snapshot.tuners.find((t) => t.id === p.tunerId);
      const host = snapshot.hosts.find((h) => h.id === tuner?.hostId);
      expect(names).toContain(`${host?.name}-${tuner?.name}`);
    }
  });

  it('読めない設定や、引き当てられない録画器は飛ばす', () => {
    const snapshot = pattern1();
    expect(pinnedTunersFromConfig('::: not yaml', snapshot)).toEqual([]);
    expect(pinnedTunersFromConfig('server: {}\n', snapshot)).toEqual([]);
    const yaml = buildMirakcConfig('mirakc_a', snapshot);
    // チューナーを消した（名前が合わない）
    const renamed = {
      ...snapshot,
      tuners: snapshot.tuners.map((t) => ({ ...t, name: `x-${t.name}` })),
    };
    expect(pinnedTunersFromConfig(yaml, renamed)).toEqual([]);
  });
});

describe('全録の設定の割り当ての固定（docs/design/timeshift-hot-change.md §4.2）', () => {
  it('局を足しても、すでに録っている局のチューナーは変わらない', () => {
    // 今：NHK総合（GR27）と日テレ（GR25）を、pt3-t1とpt3-t2で録っている。予備のpt3-t4を全録用にしてテレ朝（GR24）を足す
    const running = pattern1();
    const runningYaml = buildMirakcConfig('mirakc_a', running);
    const before = pinnedBy(running, runningYaml);
    const after: MirakcSnapshot = {
      ...before,
      tuners: before.tuners.map((t) => (t.id === 4 ? { ...t, role: 'timeshift' } : t)),
      channels: before.channels.map((c) =>
        c.name === 'テレ朝' ? { ...c, timeshiftEnabled: true } : c,
      ),
    };
    const nextYaml = buildMirakcConfig('mirakc_a', after);
    const was = tunersOf(runningYaml);
    const now = tunersOf(nextYaml);
    expect(now[serviceIdOf(after, 'NHK総合')]).toBe(was[serviceIdOf(after, 'NHK総合')]);
    expect(now[serviceIdOf(after, '日テレ')]).toBe(was[serviceIdOf(after, '日テレ')]);
    expect(now[serviceIdOf(after, 'テレ朝')]).toBe('local-pt3-t4');

    // 固定しないと、名前順で前に来るGR24がpt3-t1を取り、ほかの局のチューナーが入れ替わる
    const unpinned = tunersOf(buildMirakcConfig('mirakc_a', { ...after, pinnedTuners: [] }));
    expect(unpinned[serviceIdOf(after, 'テレ朝')]).toBe('local-pt3-t1');

    const plan = planRevisions(before, after, deployment);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.warnings.filter((w) => w.kind === 'tuner_moved')).toEqual([]);
  });

  it('チューナーの順番を入れ替えても、設定は変わらない（版ができない）', () => {
    const running = pattern1();
    const before = pinnedBy(running, buildMirakcConfig('mirakc_a', running));
    const after: MirakcSnapshot = {
      ...before,
      tuners: before.tuners.map((t) =>
        t.id === 1 ? { ...t, sortOrder: 2 } : t.id === 2 ? { ...t, sortOrder: 1 } : t,
      ),
    };
    const plan = planRevisions(before, after, deployment);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.revisions.filter((r) => r.target === 'mirakc_a')).toEqual([]);
  });

  it('割り当て直し（reassign）は順番どおりに決め直し、移る局を警告に出す', () => {
    const running = pattern1();
    const before = pinnedBy(running, buildMirakcConfig('mirakc_a', running));
    const after: MirakcSnapshot = {
      ...before,
      tuners: before.tuners.map((t) =>
        t.id === 1 ? { ...t, sortOrder: 2 } : t.id === 2 ? { ...t, sortOrder: 1 } : t,
      ),
    };
    const plan = planRevisions(before, after, deployment, { reassign: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.restartsTimeshift).toBe(true);
    expect(
      plan.warnings
        .filter((w) => w.kind === 'tuner_moved')
        .map((w) => w.channelName)
        .sort(),
    ).toEqual(['NHK総合', '日テレ']);
  });

  it('チューナーを全録用から外すと、その局だけが予備のチューナーへ移る', () => {
    const running: MirakcSnapshot = {
      ...pattern1(),
    };
    running.tuners = running.tuners.map((t) => (t.id === 4 ? { ...t, role: 'timeshift' } : t));
    const runningYaml = buildMirakcConfig('mirakc_a', running);
    const before = pinnedBy(running, runningYaml);
    const was = tunersOf(runningYaml);
    const leaving = Object.entries(was).find(([, name]) => name === 'local-pt3-t1');
    if (leaving === undefined) throw new Error('fixture');
    const after: MirakcSnapshot = {
      ...before,
      tuners: before.tuners.map((t) => (t.id === 1 ? { ...t, role: 'reserve' } : t)),
    };
    const now = tunersOf(buildMirakcConfig('mirakc_a', after));
    expect(now[Number(leaving[0])]).toBe('local-pt3-t4');
    for (const [serviceId, name] of Object.entries(was)) {
      if (serviceId !== leaving[0]) expect(now[Number(serviceId)]).toBe(name);
    }
    const plan = planRevisions(before, after, deployment);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.warnings.filter((w) => w.kind === 'tuner_moved')).toHaveLength(1);
  });
});
