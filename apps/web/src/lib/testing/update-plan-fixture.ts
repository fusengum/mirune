/*
 * 画面からの更新の見込みの試験用の値（lib/update-plan.test.ts、components/settings/UpdateWizard.test.ts）。
 */
import type { UpdatePlan } from '@mirune/shared/domain';

/** 見込みを作る */
export function planOf(over: {
  recording?: UpdatePlan['plan']['recording']['state'];
  enough?: boolean | null;
  backup?: boolean | null;
  clean?: boolean | null;
  convert?: number;
  playback?: number;
  reserve?: boolean;
  builds?: string[];
  pending?: number;
}): UpdatePlan {
  return {
    current: '0.11.0',
    target: '0.12.0',
    tag: 'v0.12.0',
    minUpdateFrom: '0.10.0',
    beforeUpdate: '',
    source: { kind: 'git', clean: over.clean ?? true },
    plan: {
      recording: {
        state: over.recording ?? 'none',
        changes: over.recording === 'needed' ? ['image'] : [],
        unknown: [],
        stations: 8,
      },
      build: { services: over.builds ?? ['web', 'worker'], lastSeconds: 720 },
      workerReplaced: true,
      migrations: { applied: 85, total: 85 + (over.pending ?? 0), pending: over.pending ?? 0 },
      disk: { availableKb: 100 * 1024 * 1024, requiredKb: 20971520, enough: over.enough ?? true },
      info: {
        convert: { active: over.convert ?? 0, queued: 0, etaSec: 1500 },
        playback: { active: over.playback ?? 0 },
        reserveRecording: over.reserve ?? false,
        migrations: { applied: 85 },
        backup: { available: over.backup ?? true },
      },
      warnings: 0,
    },
  };
}
