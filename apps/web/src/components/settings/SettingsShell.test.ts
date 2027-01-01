import type { Viewer } from '@mirune/shared/db';
import { type ReactNode, createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { issueViewerToken, newViewerKey } from '../../lib/viewer-cookie';
import type { SettingsSectionId } from './SettingsNav';

/*
 * 設定の画面を見せる相手（docs/design/users.md §20.6）：ユーザーが0人・未選択・標準ユーザー・管理者。
 * 中身（children）を描かなければ、画面の応答にもRSCのペイロードにも設定の値は入らない。
 */

const key = newViewerKey();
const state = vi.hoisted((): { viewers: unknown[]; token: string | undefined } => ({
  viewers: [],
  token: undefined,
}));
vi.mock('next/headers', () => ({
  cookies: () =>
    Promise.resolve({
      get: () => (state.token === undefined ? undefined : { value: state.token }),
    }),
}));
vi.mock('../../lib/viewers', () => ({
  loadViewers: () => Promise.resolve(state.viewers),
  readViewerKey: () => Promise.resolve(key),
  forgetViewers: () => undefined,
}));
vi.mock('../../lib/db', () => ({ getDb: () => ({}) }));
vi.mock('../../lib/how-it-works-server', () => ({ loadFigureChannels: () => Promise.resolve([]) }));
vi.mock('../../lib/store-mode', () => ({ loadStoreMode: () => Promise.resolve('convert') }));

const { SettingsShell } = await import('./SettingsShell');

const viewer = (id: number, role: 'admin' | 'standard', pinHash: string | null): Viewer =>
  ({
    id,
    displayName: `ユーザー${String(id)}`,
    color: 'blue',
    role,
    pinHash,
    pinChangedAt: pinHash === null ? null : new Date(1_000),
  }) as Viewer;
const admin = viewer(1, 'admin', 'hash');
const standard = viewer(2, 'standard', null);

const SECRET = '設定の値';
const ADMIN_ONLY: SettingsSectionId[] = ['overview', 'machines', 'users', 'access'];
const SHARED: SettingsSectionId[] = ['status', 'processing', 'licenses'];

/** 外枠が返す部品の木（中身を描くなら、設定の値を含む） */
const show = async (active: SettingsSectionId, path?: string): Promise<string> =>
  JSON.stringify(
    await SettingsShell({
      active,
      title: '題',
      ...(path === undefined ? {} : { path }),
      children: createElement('p', null, SECRET) as ReactNode,
    }),
    // 部品そのもの（next/linkなど）は循環した参照を持つので除く
    (name, value: unknown) => (name === 'type' && typeof value === 'object' ? undefined : value),
  );

/** 移す先（redirectが投げる例外のdigestは`NEXT_REDIRECT;<種類>;<行き先>;<状態>;`） */
const redirectOf = async (shown: Promise<string>): Promise<string | undefined> => {
  const error: unknown = await shown.then(
    () => undefined,
    (e: unknown) => e,
  );
  return (error as { digest?: string } | undefined)?.digest?.split(';')[2];
};

beforeEach(() => {
  state.viewers = [admin, standard];
  state.token = undefined;
});

describe('SettingsShell を見せる相手', () => {
  it.each([...ADMIN_ONLY, ...SHARED])(
    'ユーザーが0人（初期設定の直後）なら見せる：%s',
    async (id) => {
      state.viewers = [];
      expect(await show(id)).toContain(SECRET);
    },
  );

  it.each([
    ['overview', '/settings'],
    ['machines', '/settings/machines'],
    ['users', '/settings/users'],
    ['processing', '/settings/processing'],
    ['licenses', '/settings/licenses'],
    ['status', '/status'],
  ] as const)('未選択なら、ユーザーを選ぶ画面へ移す：%s', async (id, href) => {
    expect(await redirectOf(show(id))).toBe(`/viewers?next=${encodeURIComponent(href)}`);
  });

  it('未選択なら、目次にない画面も元のパスへ戻す', async () => {
    expect(await redirectOf(show('cm-skip', '/settings/cm-skip/12'))).toBe(
      `/viewers?next=${encodeURIComponent('/settings/cm-skip/12')}`,
    );
  });

  it('無効な印は未選択と同じに扱う', async () => {
    state.token = '1.1000.wrong';
    expect(await redirectOf(show('machines'))).toBe('/viewers?next=%2Fsettings%2Fmachines');
  });

  it('PINのある管理者1人だけのときも、未選択なら移す', async () => {
    state.viewers = [admin];
    expect(await redirectOf(show('machines'))).toBe('/viewers?next=%2Fsettings%2Fmachines');
  });

  it.each(ADMIN_ONLY)('標準ユーザーには、設定の値を出さず案内だけを出す：%s', async (id) => {
    state.token = issueViewerToken(key, standard);
    const shown = await show(id);
    expect(shown).toContain('この画面は管理者のみ使用できます。');
    expect(shown).not.toContain(SECRET);
  });

  it.each(SHARED)('標準ユーザーにも、設定の値ではない画面は見せる：%s', async (id) => {
    state.token = issueViewerToken(key, standard);
    expect(await show(id)).toContain(SECRET);
  });

  it.each([...ADMIN_ONLY, ...SHARED])('管理者には見せる：%s', async (id) => {
    state.token = issueViewerToken(key, admin);
    expect(await show(id)).toContain(SECRET);
  });
});
