/**
 * 今の要求のユーザーを決める。
 *
 * ログインはなく、端末が覚えた人（Cookie `mirune-viewer`）か、ユーザーが1人だけならその人。それ以外はnull（選ぶ画面へ送る）。
 * 要求のヘッダー（前に置いたプロキシが付けるものを含む）は見ない。
 *
 * @see docs/design/users.md §5
 * @module
 */
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { type CurrentUser, toCurrentUser } from './users';
import { VIEWER_COOKIE, resolveViewerId } from './viewer-cookie';
import { forgetViewers, loadViewers, readViewerKey } from './viewers';

/**
 * 今の人を決める。Cookieを読む要求の中で呼ぶ（画面のサーバー部品とAPI）
 *
 * @returns 今の人。決められなければnull
 */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  return currentUserFromToken((await cookies()).get(VIEWER_COOKIE)?.value);
}

/**
 * マーカー（Cookieの値）から今の人を決める。要求の外（Cookieヘッダーを自分で読むAPI）でも使う
 *
 * @param token Cookie `mirune-viewer`の値。Cookieがなければundefined
 * @returns 今の人。決められなければnull
 */
export async function currentUserFromToken(token: string | undefined): Promise<CurrentUser | null> {
  const viewers = await loadViewers();
  // マーカーがなく1人だけのときは、鍵を読まずに済む
  const key = token === undefined ? null : await readViewerKey();
  const id = resolveViewerId(token, key, viewers);
  const row = viewers.find((v) => v.id === id);
  return row === undefined ? null : toCurrentUser(row);
}

/**
 * このMirune共通の操作（設定、初期設定）で、記録のために残す「操作した人」のIDを返す。
 * 人を選んでいなくても動く（最初の人を作る前の初期設定など）ので、いなければnull（`created_by`はNULLでよい）
 *
 * @returns 操作した人のID。決められなければnull
 */
export async function getActorId(): Promise<number | null> {
  return (await getCurrentUser())?.id ?? null;
}

/**
 * 画面の先頭で、`requireSetupDone`のあとに呼ぶ。人を決められなければ、人が0人なら「最初の人を作る」画面、
 * 1人以上なら選ぶ画面へ移す（戻り先は`next`。同じサイトのパスのみ）。
 * ページのサーバー部品は要求のパスを知らないので、呼ぶ側が`next`を渡す
 *
 * @param next 選んだあとに戻るパス
 * @returns 今の人
 */
export async function requireViewer(next: string): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (user !== null) return user;
  const viewers = await loadViewers();
  redirect(viewers.length === 0 ? '/viewers/new' : `/viewers?next=${encodeURIComponent(next)}`);
}

/** ユーザーの一覧の使い回しを捨てる（ユーザーを足す・変える・消したあと、試験でテーブルを空にしたあと） */
export function forgetCurrentUser(): void {
  forgetViewers();
}
