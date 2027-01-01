import { describe, expect, it } from 'vitest';
import { viewerFormChanged } from './ViewerForm';

const untouched = {
  name: 'たろう',
  color: 'blue',
  admin: false,
  pinMode: 'keep',
  pin: '',
} as const;
const initial = { name: 'たろう', color: 'blue', hasPin: true, isAdmin: false } as const;

describe('ユーザーの追加・変更の欄が変わったか（閉じる前の確認）', () => {
  it('開いたときのままなら変わっていない', () => {
    expect(viewerFormChanged(initial, false, untouched)).toBe(false);
    expect(
      viewerFormChanged({ name: '', color: 'blue', hasPin: false }, false, {
        ...untouched,
        name: '',
        pinMode: 'change',
      }),
    ).toBe(false);
  });

  it('PINが必須の欄は、管理者の印が付いた状態を初めの状態とする', () => {
    expect(
      viewerFormChanged({ name: '', color: 'blue', hasPin: false }, true, {
        ...untouched,
        name: '',
        admin: true,
        pinMode: 'change',
      }),
    ).toBe(false);
  });

  it('名前・色・管理者・PINの操作・PINの入力のどれかが変われば変わった', () => {
    expect(viewerFormChanged(initial, false, { ...untouched, name: 'たろ' })).toBe(true);
    expect(viewerFormChanged(initial, false, { ...untouched, color: 'red' })).toBe(true);
    expect(viewerFormChanged(initial, false, { ...untouched, admin: true })).toBe(true);
    expect(viewerFormChanged(initial, false, { ...untouched, pinMode: 'remove' })).toBe(true);
    expect(viewerFormChanged(initial, false, { ...untouched, pinMode: 'change', pin: '1' })).toBe(
      true,
    );
  });
});
