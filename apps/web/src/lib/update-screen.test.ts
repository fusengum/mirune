import { describe, expect, it } from 'vitest';
import { updateHeadline } from './update-screen';

const base = {
  running: null,
  configured: true,
  checked: true,
  checkOk: true,
  newVersion: null,
} as const;

describe('updateHeadline', () => {
  it('確認に成功し、新しいバージョンがなければ「Miruneは最新です。」', () => {
    expect(updateHeadline(base)).toEqual({ kind: 'latest', title: 'Miruneは最新です。' });
  });

  it('新しいバージョンがあれば、そのバージョンを表示する', () => {
    expect(updateHeadline({ ...base, newVersion: '0.12.8' })).toEqual({
      kind: 'available',
      title: '新しいバージョン（v0.12.8）があります。',
    });
  });

  it('確認に失敗しても、前回の確認で見つかった新しいバージョンを優先する', () => {
    expect(updateHeadline({ ...base, checkOk: false, newVersion: '0.12.8' }).kind).toBe(
      'available',
    );
    expect(updateHeadline({ ...base, checkOk: false })).toEqual({
      kind: 'check-failed',
      title: '新しいバージョンを確認できませんでした。',
    });
  });

  it('まだ確認していない', () => {
    expect(updateHeadline({ ...base, checked: false, checkOk: false }).title).toBe(
      'まだ確認していません。',
    );
  });

  it('確認が設定されていなければ、未設定を表示する', () => {
    expect(updateHeadline({ ...base, configured: false, newVersion: '0.12.8' }).kind).toBe(
      'not-configured',
    );
  });

  it('実行中の更新か復元を、ほかの状態より優先する', () => {
    expect(updateHeadline({ ...base, running: 'update-apply', newVersion: '0.12.8' })).toEqual({
      kind: 'running',
      title: 'Miruneを更新中',
    });
    expect(updateHeadline({ ...base, running: 'update-rollback' }).title).toBe(
      '元のバージョンに復元中',
    );
  });
});
