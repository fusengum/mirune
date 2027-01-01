/**
 * ユーザーを端末で覚えるマーカー（Cookie `mirune-viewer`）の発行と検証。副作用のない部品のみ。
 *
 * 形式は`<人の番号>.<PINの世代（pin_changed_atのミリ秒、なければ0）>.<HMAC-SHA256>`。署名の鍵は設定`viewers.cookie_key`。
 * 番号を書き換えても、署名が合わないので別の人にはなれない。PINを変えると世代が変わり、覚えていた端末は選び直しになる。
 *
 * @see docs/design/users.md §3
 * @module
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** マーカーを入れるCookieの名前 */
export const VIEWER_COOKIE = 'mirune-viewer';
/** Cookieの有効期間（秒）。400日（ブラウザの上限） */
export const VIEWER_COOKIE_MAX_AGE_SEC = 400 * 24 * 60 * 60;

/** マーカーの材料になる、ユーザーの行の一部 */
export interface ViewerStamp {
  id: number;
  /** PINを最後に変えた時刻。PINがなければ`null` */
  pinChangedAt: Date | null;
  /** PINのハッシュ。あれば、ユーザーが1人だけでも選択画面でPINを入力する */
  pinHash?: string | null;
}

/**
 * 署名の鍵を作る
 *
 * @returns base64の32バイトの鍵
 */
export const newViewerKey = (): string => randomBytes(32).toString('base64');

const versionOf = (viewer: ViewerStamp): number => viewer.pinChangedAt?.getTime() ?? 0;

function sign(key: string, id: number, version: number): string {
  return createHmac('sha256', Buffer.from(key, 'base64'))
    .update(`mirune-viewer:${id}.${version}`)
    .digest('base64url');
}

/**
 * マーカーを発行する
 *
 * @param key 署名の鍵（base64）
 * @param viewer マーカーに結ぶユーザー
 * @returns Cookieの値
 */
export function issueViewerToken(key: string, viewer: ViewerStamp): string {
  const version = versionOf(viewer);
  return `${viewer.id}.${version}.${sign(key, viewer.id, version)}`;
}

/**
 * マーカーが今の鍵で署名され、今のPINの世代と合う人の番号を返す
 *
 * @param token Cookieの値
 * @param key 署名の鍵。未設定なら`null`
 * @param viewers 照合するユーザーの一覧
 * @returns 人の番号。合わなければ`null`
 */
export function verifyViewerToken(
  token: string | undefined,
  key: string | null,
  viewers: readonly ViewerStamp[],
): number | null {
  if (token === undefined || key === null || token.length > 200) return null;
  const match = /^(\d{1,15})\.(\d{1,15})\.([A-Za-z0-9_-]+)$/.exec(token);
  if (match === null) return null;
  const id = Number(match[1]);
  const version = Number(match[2]);
  const viewer = viewers.find((v) => v.id === id);
  if (viewer === undefined || versionOf(viewer) !== version) return null;
  const given = Buffer.from(match[3] ?? '');
  const expected = Buffer.from(sign(key, id, version));
  return given.length === expected.length && timingSafeEqual(given, expected) ? id : null;
}

/**
 * 今の人の番号。マーカーが合えばその人、なければユーザーが1人でPINのないときのみその人（マーカーは出さない）、それ以外は`null`
 *
 * @see docs/design/users.md §5
 * @param token Cookieの値
 * @param key 署名の鍵。未設定なら`null`
 * @param viewers 照合するユーザーの一覧
 * @returns 人の番号。決まらなければ`null`
 */
export function resolveViewerId(
  token: string | undefined,
  key: string | null,
  viewers: readonly ViewerStamp[],
): number | null {
  const remembered = verifyViewerToken(token, key, viewers);
  if (remembered !== null) return remembered;
  const only = viewers.length === 1 ? viewers[0] : undefined;
  return only !== undefined && (only.pinHash ?? null) === null ? only.id : null;
}

const attributes = (secure: boolean): string[] => [
  'Path=/',
  'HttpOnly',
  'SameSite=Lax',
  ...(secure ? ['Secure'] : []),
];

/**
 * マーカーを覚えさせる`Set-Cookie`の値を作る
 *
 * @param token {@link issueViewerToken}の値
 * @param secure HTTPSのとき`true`（`Secure`を付ける）
 * @returns `Set-Cookie`ヘッダーの値
 */
export function viewerCookie(token: string, secure: boolean): string {
  return [
    `${VIEWER_COOKIE}=${token}`,
    ...attributes(secure),
    `Max-Age=${VIEWER_COOKIE_MAX_AGE_SEC}`,
  ].join('; ');
}

/**
 * 覚えた人を忘れる（「ユーザーを切り替える」）`Set-Cookie`の値を作る
 *
 * @param secure HTTPSのとき`true`
 * @returns `Set-Cookie`ヘッダーの値
 */
export function clearViewerCookie(secure: boolean): string {
  return [`${VIEWER_COOKIE}=`, ...attributes(secure), 'Max-Age=0'].join('; ');
}

/**
 * `Cookie`ヘッダーからマーカーを取り出す
 *
 * @param header `Cookie`ヘッダーの値
 * @returns マーカー。なければ`undefined`
 */
export function viewerTokenFromHeader(header: string | null): string | undefined {
  if (header === null) return undefined;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === VIEWER_COOKIE) return rest.join('=');
  }
  return undefined;
}
