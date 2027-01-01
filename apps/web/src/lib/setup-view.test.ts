import { describe, expect, it } from 'vitest';
import { decideDeploymentPattern } from './setup-plan';
import { decideSetupView } from './setup-state';

describe('decideSetupView（/setup を誰にどう出すか）', () => {
  it('初期設定の途中：開いた人には誰でもウィザード（ログインも管理者もない）', () => {
    expect(decideSetupView({ gate: { kind: 'setup', step: 2 } })).toBe('wizard');
  });
  it('完了済みなら設定画面へ', () => {
    expect(decideSetupView({ gate: { kind: 'done' } })).toBe('redirect_settings');
  });
});

describe('decideDeploymentPattern', () => {
  it('このマシンのみなら1（一体）', () => {
    expect(
      decideDeploymentPattern({
        hostKinds: ['local'],
        manageMirakcB: true,
        sharedMirakurun: false,
      }),
    ).toBe(1);
    expect(
      decideDeploymentPattern({
        hostKinds: ['local'],
        manageMirakcB: false,
        sharedMirakurun: true,
      }),
    ).toBe(1);
  });
  it('ネットワーク越しが1台でBを用意するなら2、2台以上なら6', () => {
    expect(
      decideDeploymentPattern({
        hostKinds: ['mirakc'],
        manageMirakcB: true,
        sharedMirakurun: false,
      }),
    ).toBe(2);
    expect(
      decideDeploymentPattern({
        hostKinds: ['local', 'mirakc', 'mirakurun'],
        manageMirakcB: true,
        sharedMirakurun: false,
      }),
    ).toBe(6);
  });
  it('Bを用意しないなら3、既存のMirakurunを共用するなら4', () => {
    expect(
      decideDeploymentPattern({
        hostKinds: ['mirakurun'],
        manageMirakcB: false,
        sharedMirakurun: false,
      }),
    ).toBe(3);
    expect(
      decideDeploymentPattern({
        hostKinds: ['mirakurun'],
        manageMirakcB: true,
        sharedMirakurun: true,
      }),
    ).toBe(4);
  });
});
