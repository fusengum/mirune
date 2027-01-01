/**
 * ユーザーの切り替え（ブラウザ側）。移ったあとは画面が替わる（Cookieが変わるので、全体を読み直す）。
 *
 * @see docs/design/users.md §3
 * @module
 */

/**
 * 全体を読み直して移る（Cookieが変わるので、サーバーの部品も描き直す）
 *
 * @param url - 移る先のURL
 */
export function go(url: string): void {
  window.location.assign(url);
}

const here = (): string => `${window.location.pathname}${window.location.search}`;

/**
 * 「ユーザーを切り替える」：この端末が覚えた人を忘れて、選ぶ画面へ移る。
 */
export async function switchViewer(): Promise<void> {
  await fetch('/api/viewers/forget', { method: 'POST' }).catch(() => null);
  const target = `/viewers?next=${encodeURIComponent(here())}`;
  go(target);
}

/**
 * メニューで人を選ぶ。PINのある人は、PINの面で選ぶ
 *
 * @param viewer - 選んだユーザー（idとPINの有無）
 * @param viewer.id - ユーザーのid
 * @param viewer.hasPin - PINがあるか
 */
export async function chooseViewer(viewer: { id: number; hasPin: boolean }): Promise<void> {
  if (viewer.hasPin) {
    const target = `/viewers?who=${viewer.id}&next=${encodeURIComponent(here())}`;
    go(target);
    return;
  }
  const response = await fetch(`/api/viewers/${viewer.id}/select`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }).catch(() => null);
  if (response?.ok !== true) return;
  // PINのない管理者は、PINの設定の面へ
  const body = (await response.json().catch(() => null)) as { pinSetupRequired?: boolean } | null;
  if (body?.pinSetupRequired === true) go('/user');
  else window.location.reload();
}
