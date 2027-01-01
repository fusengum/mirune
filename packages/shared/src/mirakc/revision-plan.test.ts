import { describe, expect, it } from 'vitest';
import { patternSplitTuners } from './fixtures';
import { applyEdits, nextMaintenanceAt, planRevisions } from './revision-plan';

const deployment = { pattern: 1, manageMirakcB: true };

describe('planRevisions（設定画面の保存を版にする）', () => {
  it('何も変えなければ版はできない（反映も途切れもない）', () => {
    const before = patternSplitTuners();
    const plan = planRevisions(
      before,
      applyEdits(before, { tuners: [], channels: [] }),
      deployment,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.revisions).toEqual([]);
    expect(plan.restartsTimeshift).toBe(false);
    expect(plan.warnings).toEqual([]);
  });

  it('DR（放送画質）の期間を変えると A の版ができ、未変換が消える警告が付く', () => {
    const before = patternSplitTuners();
    const target = before.channels.find((c) => c.timeshiftEnabled);
    if (target === undefined) throw new Error('fixture');
    const after = applyEdits(before, {
      tuners: [],
      channels: [
        {
          id: target.id,
          timeshiftEnabled: true,
          ringDays: 1,
          quality: 'standard',
          retentionDays: 14,
          ringStorageId: target.ringStorageId,
        },
      ],
    });
    const plan = planRevisions(before, after, deployment);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.revisions.map((r) => r.target)).toEqual(['mirakc_a']);
    expect(plan.restartsTimeshift).toBe(true);
    expect(plan.revisions[0]?.ringPlan?.entries.length).toBeGreaterThan(0);
    expect(plan.warnings).toEqual([
      { kind: 'ring_resize', channelName: target.name, beforeDays: 2, afterDays: 1 },
    ]);
  });

  it('全録から外す局には、DR（放送画質）が期間まで残る警告が付く', () => {
    const before = patternSplitTuners();
    const target = before.channels.find((c) => c.timeshiftEnabled);
    if (target === undefined) throw new Error('fixture');
    const after = applyEdits(before, {
      tuners: [],
      channels: [
        {
          id: target.id,
          timeshiftEnabled: false,
          ringDays: target.ringDays,
          quality: 'standard',
          retentionDays: 14,
          ringStorageId: target.ringStorageId,
        },
      ],
    });
    const plan = planRevisions(before, after, deployment);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.warnings).toEqual([
      { kind: 'detached', channelId: target.id, channelName: target.name },
    ]);
  });

  it('全録用のチューナーを全部外すと設定を作れない（保存させない）', () => {
    const before = patternSplitTuners();
    const after = applyEdits(before, {
      tuners: before.tuners.map((t) => ({ id: t.id, role: 'reserve' as const })),
      channels: [],
    });
    const plan = planRevisions(before, after, deployment);
    expect(plan.ok).toBe(false);
    if (plan.ok) return;
    expect(plan.issues.length).toBeGreaterThan(0);
  });

  it('予約・視聴を持たない構成（パターン 3）では A の版のみ', () => {
    const before = patternSplitTuners();
    const after = applyEdits(before, {
      tuners: before.tuners.map((t) => ({ id: t.id, role: 'timeshift' as const })),
      channels: [],
    });
    const plan = planRevisions(before, after, { pattern: 3, manageMirakcB: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.revisions.every((r) => r.target === 'mirakc_a')).toBe(true);
  });
});

describe('planRevisions：予約・視聴用のチューナーが0台になる保存', () => {
  const allTimeshift = (before: ReturnType<typeof patternSplitTuners>) =>
    applyEdits(before, {
      tuners: before.tuners.map((t) => ({ id: t.id, role: 'timeshift' as const })),
      channels: [],
    });

  it('1台以上から0台になるときは、保存でき、Bは空の設定になり、警告が1つ付く', () => {
    const before = patternSplitTuners();
    expect(before.tuners.some((t) => t.role === 'reserve')).toBe(true);
    const plan = planRevisions(before, allTimeshift(before), deployment);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.revisions.map((r) => r.target)).toContain('mirakc_b');
    expect(plan.warnings.filter((w) => w.kind === 'no_reserve_tuner')).toHaveLength(1);
  });

  it('すでに0台のまま変わらないときは、警告も版も作らない', () => {
    const base = patternSplitTuners();
    const before = allTimeshift(base);
    const plan = planRevisions(before, before, deployment);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.revisions).toEqual([]);
    expect(plan.warnings).toEqual([]);
  });

  it('forceAllなら、0台のままでも警告を返し、Bの版を作る', () => {
    const before = allTimeshift(patternSplitTuners());
    const plan = planRevisions(before, before, deployment, { forceAll: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.revisions.map((r) => r.target)).toEqual(['mirakc_a', 'mirakc_b']);
    expect(plan.warnings.filter((w) => w.kind === 'no_reserve_tuner')).toHaveLength(1);
  });

  it('Bを管理しない構成（パターン3）では警告しない', () => {
    const before = patternSplitTuners();
    const plan = planRevisions(before, allTimeshift(before), { pattern: 3, manageMirakcB: true });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.warnings.some((w) => w.kind === 'no_reserve_tuner')).toBe(false);
  });
});

describe('nextMaintenanceAt', () => {
  it('日本時間の次の到来。過ぎていれば翌日', () => {
    // 2026-11-08 12:00 JST
    const now = new Date('2026-11-08T03:00:00Z');
    expect(nextMaintenanceAt('04:00', now).toISOString()).toBe('2026-11-08T19:00:00.000Z');
    expect(nextMaintenanceAt('15:30', now).toISOString()).toBe('2026-11-08T06:30:00.000Z');
  });
});
