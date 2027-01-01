/**
 * 管理者の確認。このMirune共通の設定の変更とユーザーの管理は、管理者だけができる。
 *
 * 画面のボタンを隠すだけにせず、サーバーで今のユーザーを確かめる。人の一覧は使い回しを通さず毎回読む
 * （役割の変更をすぐ効かせるため）。Server Actionsを使う場合は、先頭で`denyUnlessAdmin`と同じ確認（{@link checkAdmin}）を呼ぶ。
 *
 * @see docs/design/users.md §20.3
 * @module
 */
import { type Database, type Viewer, listViewers } from '@mirune/shared/db';
import { json } from './api';
import { getDb } from './db';
import { resolveViewerId, viewerTokenFromHeader } from './viewer-cookie';
import { readViewerKey } from './viewers';

/** 管理者の確認を通らなかった理由（応答の`error`に入れる） */
export type AdminError = 'viewer_required' | 'admin_required' | 'admin_pin_required';

/** 管理者の確認の結果。通れば今のユーザー（ユーザーが0人のあいだはnull）、通らなければ応答のステータスと理由 */
export type AdminVerdict =
  { ok: true; viewer: Viewer | null } | { ok: false; status: 401 | 403; error: AdminError };

/**
 * マーカー（Cookie `mirune-viewer`）の人が管理者か確かめる。ユーザーが0人（初期設定のあいだ）は通す。
 * PINのない管理者（移行の直後）は断る。先にPINの設定が必要なため
 *
 * @param token Cookie `mirune-viewer`の値。Cookieがなければundefined
 * @param db DBの接続
 * @returns 管理者なら`ok: true`と今のユーザー。違えば401（ユーザーを決められない）か403（管理者でない、PINがない）
 */
export async function checkAdmin(
  token: string | undefined,
  db: Database = getDb(),
): Promise<AdminVerdict> {
  const rows = await listViewers(db);
  if (rows.length === 0) return { ok: true, viewer: null };
  const key = token === undefined ? null : await readViewerKey(db);
  const id = resolveViewerId(token, key, rows);
  const viewer = rows.find((v) => v.id === id);
  if (viewer === undefined) return { ok: false, status: 401, error: 'viewer_required' };
  if (viewer.role !== 'admin') return { ok: false, status: 403, error: 'admin_required' };
  if (viewer.pinHash === null) return { ok: false, status: 403, error: 'admin_pin_required' };
  return { ok: true, viewer };
}

/**
 * 要求の持ち主が管理者か確かめる
 *
 * @param request 受け取った要求
 * @returns 管理者でなければ返す応答、通すならnull
 */
export async function denyUnlessAdmin(request: Request): Promise<Response | null> {
  const verdict = await checkAdmin(viewerTokenFromHeader(request.headers.get('cookie')));
  return verdict.ok ? null : json(verdict.status, { error: verdict.error });
}

/**
 * 管理者だけのAPIか判定する（このMirune共通の設定の読み取りと変更。標準ユーザーには設定の値を読むAPIも断る）。
 * ユーザーの管理は`viewers-api`が自分で確かめる。再生や表示に要る値は、`/api/settings`の外の専用のAPIが返す
 *
 * @param pathname 要求のパス
 * @returns 管理者だけのAPIならtrue
 */
export function isAdminOnlyRequest(pathname: string): boolean {
  return pathname.startsWith('/api/settings/') || pathname.startsWith('/api/detached-rings');
}
