import { describe, expect, it } from 'vitest';
import { canReloadNow, isNewBuild } from './app-update';

describe('isNewBuild', () => {
  it('サーバーのビルドが違えば新しい', () => {
    expect(isNewBuild('200', '100')).toBe(true);
  });
  it('同じなら新しくない', () => {
    expect(isNewBuild('100', '100')).toBe(false);
  });
  it('読めなかった・印がないときは新しいとみなさない', () => {
    expect(isNewBuild(null, '100')).toBe(false);
    expect(isNewBuild('', '100')).toBe(false);
    expect(isNewBuild('200', '')).toBe(false);
  });
});

describe('canReloadNow', () => {
  it('再生画面では待つ', () => {
    expect(canReloadNow('/watch/123')).toBe(false);
  });
  it('ほかの画面ではすぐに読み込み直す', () => {
    expect(canReloadNow('/')).toBe(true);
    expect(canReloadNow('/guide')).toBe(true);
  });
  it('「Miruneの更新」の画面では、更新の進み具合が読み込み直すので読み込み直さない', () => {
    expect(canReloadNow('/settings/update')).toBe(false);
    expect(canReloadNow('/settings')).toBe(true);
  });
});
