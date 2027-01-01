/**
 * ユーザーのAPIの処理。選ぶ・足す・変える・忘れる・消す。呼び出すのは`app/api/viewers/**`のroute。
 *
 * PINは4桁の数字で、人ごとに間違いを数える。選ぶ・忘れるは、人を選んでいなくても呼べる。
 * 足す・消す・ほかの人を変える・役割を変えるのは管理者だけ（最初の人を作るときを除く）。
 * 自分の名前・色・PINは、本人が変えられる（PINのある人は今のPINが必要）。
 *
 * @see docs/design/users.md §3〜§5、§20
 * @module
 */
import { eq } from 'drizzle-orm';
import {
  type Database,
  type Viewer,
  createViewer,
  deleteViewer,
  listViewers,
  updateViewer,
  users,
} from '@mirune/shared/db';
import { isUserRole, isViewerColor, isViewerPin } from '@mirune/shared/domain';
import { denyUnlessAdmin } from './admin';
import { json } from './api';
import { isHttps } from './auth';
import { currentUserFromToken } from './current-user';
import { getDb } from './db';
import { getEnv } from './env';
import { deleteStreamerCapture } from './streamer';
import {
  clearViewerCookie,
  issueViewerToken,
  viewerCookie,
  viewerTokenFromHeader,
} from './viewer-cookie';
import {
  type PinVerdict,
  checkViewerPin,
  ensureViewerKey,
  forgetViewers,
  hashPin,
  toViewerInfo,
} from './viewers';

/**
 * 要求のCookieからマーカーを取り出す
 *
 * @param request 要求
 * @returns マーカー。なければ`undefined`
 */
const tokenOf = (request: Request): string | undefined =>
  viewerTokenFromHeader(request.headers.get('cookie'));

/**
 * 要求のJSONの本文を読む
 *
 * @param request 要求
 * @returns 本文のオブジェクト。JSONでなければ空のオブジェクト
 */
const readBody = async (request: Request): Promise<Record<string, unknown>> => {
  const body: unknown = await request.json().catch(() => null);
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
};

/**
 * マーカーのSet-Cookie（その人を、この端末で覚える）
 *
 * @param db DB
 * @param request 要求
 * @param viewer 覚える人
 * @returns 応答に付けるヘッダー
 */
async function rememberHeader(
  db: Database,
  request: Request,
  viewer: Pick<Viewer, 'id' | 'pinChangedAt'>,
): Promise<Record<string, string>> {
  const key = await ensureViewerKey(db);
  return {
    'set-cookie': viewerCookie(
      issueViewerToken(key, viewer),
      isHttps(request.headers, request.url),
    ),
  };
}

/**
 * PINの確認の結果を、応答にする
 *
 * @param verdict PINの確認の結果
 * @returns 失敗の応答（429・404・401）。合っていれば`null`
 */
function pinFailure(verdict: PinVerdict): Response | null {
  if (verdict.ok) return null;
  if (verdict.reason === 'too_many_attempts') {
    return json(
      429,
      { error: 'too_many_attempts', retryAfterSec: verdict.retryAfterSec },
      { 'retry-after': String(verdict.retryAfterSec) },
    );
  }
  return verdict.reason === 'not_found'
    ? json(404, { error: 'not_found' })
    : json(401, { error: 'wrong_pin' });
}

/**
 * パスのIDを数にする
 *
 * @param value パスの値
 * @returns 数。数字でなければ`null`
 */
const idOf = (value: string): number | null => (/^\d{1,15}$/.test(value) ? Number(value) : null);

/**
 * ユーザーの変更の失敗のコードをステータスにする
 *
 * @param error 失敗のコード
 * @returns 409（`limit`・`last_admin`・`last`）または400
 */
const errorStatus = (error: string): number =>
  error === 'limit' || error === 'last_admin' || error === 'last' ? 409 : 400;

/**
 * ユーザーを足す（最初の人、設定の「ユーザーの管理」）。最初の人は管理者で、PINが必須。
 * 2人目からは管理者だけが足せる（`role`は`admin`か`standard`。管理者はPINが必須）。足した人が、この端末の最初の人なら覚える
 *
 * @param request 要求（本文は`name`・`color`・`pin`・`role`）
 * @returns 201（`{ viewer }`。覚えるときは`set-cookie`付き）、400（`bad_request`、または`createViewer`の失敗コード）、409（`limit`など）、
 *   2人目以降を管理者以外が足そうとしたときは{@link denyUnlessAdmin}の応答
 */
export async function handleCreateViewer(request: Request): Promise<Response> {
  const db = getDb();
  const body = await readBody(request);
  const { name, color, pin, role } = body;
  if (
    typeof name !== 'string' ||
    !isViewerColor(color) ||
    !(pin === undefined || pin === null || isViewerPin(pin)) ||
    !(role === undefined || isUserRole(role))
  ) {
    return json(400, { error: 'bad_request' });
  }
  const before = await listViewers(db);
  if (before.length > 0) {
    const denied = await denyUnlessAdmin(request);
    if (denied !== null) return denied;
  }
  // 2人目を足すとき、マーカーのない端末は選び直しになる。足した端末だけは、今の人を覚えさせる（docs/design/users.md §5）
  const current = await currentUserFromToken(tokenOf(request));
  const result = await createViewer(db, {
    name,
    color,
    pinHash: typeof pin === 'string' ? await hashPin(pin) : null,
    role: before.length === 0 ? 'admin' : (role ?? 'standard'),
  });
  forgetViewers();
  if (!result.ok) return json(errorStatus(result.error), { error: result.error });
  const remember =
    before.length === 0
      ? result.viewer
      : current === null
        ? null
        : (before.find((v) => v.id === current.id) ?? null);
  return json(
    201,
    { viewer: toViewerInfo(result.viewer) },
    remember === null ? {} : await rememberHeader(db, request, remember),
  );
}

/**
 * 選ぶ。PINのある人は4桁が合ったとき、この端末で覚える。
 * PINのない管理者（移行の直後）は選べるが、`pinSetupRequired`で知らせ、画面はPINの設定を求める
 *
 * @param request 要求（本文は`pin`）
 * @param rawId パスのユーザーのID
 * @returns 200（`{ viewer, pinSetupRequired }`と`set-cookie`）、404（`not_found`）、401（`wrong_pin`）、429（`too_many_attempts`、`retryAfterSec`）
 */
export async function handleSelectViewer(request: Request, rawId: string): Promise<Response> {
  const db = getDb();
  const id = idOf(rawId);
  if (id === null) return json(404, { error: 'not_found' });
  const { pin } = await readBody(request);
  const failure = pinFailure(
    await checkViewerPin(db, id, typeof pin === 'string' ? pin : undefined),
  );
  if (failure !== null) return failure;
  const [row] = await db
    .update(users)
    .set({ lastSeenAt: new Date() })
    .where(eq(users.id, id))
    .returning();
  if (row === undefined) return json(404, { error: 'not_found' });
  return json(
    200,
    { viewer: toViewerInfo(row), pinSetupRequired: row.role === 'admin' && row.pinHash === null },
    await rememberHeader(db, request, row),
  );
}

/**
 * PINが合うかだけ確かめる（変更と削除の前の確認）
 *
 * @param request 要求（本文は`pin`）
 * @param rawId パスのユーザーのID
 * @returns 200（`{ ok: true }`）、404（`not_found`）、401（`wrong_pin`）、429（`too_many_attempts`）
 */
export async function handleVerifyPin(request: Request, rawId: string): Promise<Response> {
  const id = idOf(rawId);
  if (id === null) return json(404, { error: 'not_found' });
  const { pin } = await readBody(request);
  const failure = pinFailure(
    await checkViewerPin(getDb(), id, typeof pin === 'string' ? pin : undefined),
  );
  return failure ?? json(200, { ok: true });
}

/**
 * 名前・色・PIN・役割を変える。
 * - 自分：名前・色・PINを変えられる。PINのある人は今のPIN（`currentPin`）が合うことが必要。`pin`は、省けば変えない、4桁なら付ける・変える、
 *   nullなら外す（管理者は外せない）
 * - ほかの人：管理者だけが、名前・色・役割を変えられ、PINは外せる（`pin: null`。忘れたとき）。新しいPINは本人だけが付ける
 *   （PINのない人を管理者にするときだけ、同じ要求で最初のPINを付けられる）
 * - 役割（`role`）を変えられるのは管理者だけ。最後の管理者は外せず（409 `last_admin`）、PINのない人は管理者にできない（400 `pin_required`）
 *
 * @param request 要求（本文は`name`・`color`・`pin`・`role`・`currentPin`）
 * @param rawId パスのユーザーのID
 * @returns 200（`{ viewer }`。自分を変えたときは新しいマーカーの`set-cookie`付き）、400（`bad_request`など）、404（`not_found`）、
 *   409（`last_admin`など）、401・429（今のPINの確認の失敗）、管理者以外が許されない変更をしたときは{@link denyUnlessAdmin}の応答
 */
export async function handleUpdateViewer(request: Request, rawId: string): Promise<Response> {
  const db = getDb();
  const id = idOf(rawId);
  if (id === null) return json(404, { error: 'not_found' });
  const body = await readBody(request);
  const { name, color, pin, role, currentPin } = body;
  if (
    !(name === undefined || typeof name === 'string') ||
    !(color === undefined || isViewerColor(color)) ||
    !(pin === undefined || pin === null || isViewerPin(pin)) ||
    !(role === undefined || isUserRole(role))
  ) {
    return json(400, { error: 'bad_request' });
  }
  // 今の人は、変える前に決める（PINを変えると、いま持っているマーカーが合わなくなるため）
  const current = await currentUserFromToken(tokenOf(request));
  const self = current?.id === id;
  if (!self || role !== undefined) {
    const denied = await denyUnlessAdmin(request);
    if (denied !== null) return denied;
  }
  if (self) {
    const failure = pinFailure(
      await checkViewerPin(db, id, typeof currentPin === 'string' ? currentPin : undefined),
    );
    if (failure !== null) return failure;
  } else if (typeof pin === 'string' && role !== 'admin') {
    // ほかの人のPINは、本人だけが付ける。例外は、PINのない人を管理者にするとき（管理者が最初のPINを付ける）
    return json(400, { error: 'bad_request' });
  }
  const result = await updateViewer(db, id, {
    ...(name === undefined ? {} : { name }),
    ...(color === undefined ? {} : { color }),
    ...(role === undefined ? {} : { role }),
    ...(pin === undefined ? {} : { pinHash: pin === null ? null : await hashPin(pin) }),
  });
  forgetViewers();
  if (!result.ok) {
    return json(result.error === 'not_found' ? 404 : errorStatus(result.error), {
      error: result.error,
    });
  }
  // PINを変えるとマーカーの世代が変わる。この端末がその人を覚えていたなら、新しいマーカーに替える（ほかの端末は選び直し）
  const headers = self ? await rememberHeader(db, request, result.viewer) : {};
  return json(200, { viewer: toViewerInfo(result.viewer) }, headers);
}

/**
 * この端末が覚えた人を忘れる（「ユーザーを切り替える」）
 *
 * @param request 要求
 * @returns 200（`{ ok: true }`。Cookieを消す`set-cookie`付き）
 */
export function handleForgetViewer(request: Request): Response {
  return json(
    200,
    { ok: true },
    { 'set-cookie': clearViewerCookie(isHttps(request.headers, request.url)) },
  );
}

/**
 * ユーザーを消す（管理者だけ。docs/design/users.md §11）。`how`は残した番組とキャプチャを「共通に移動する」（move）か「一緒に消す」（delete）か。
 * 最後の1人（409 `last`）と最後の管理者（409 `last_admin`）は消せない。
 * この端末がその人を覚えていたなら、覚えを忘れる（選ぶ画面になる）
 *
 * @param request 要求（本文は`how`）
 * @param rawId パスのユーザーのID
 * @returns 200（`{ ok: true }`）、400（`bad_request`）、404（`not_found`）、409（`last`・`last_admin`）、管理者以外は{@link denyUnlessAdmin}の応答
 */
export async function handleDeleteViewer(request: Request, rawId: string): Promise<Response> {
  const db = getDb();
  const id = idOf(rawId);
  if (id === null) return json(404, { error: 'not_found' });
  const denied = await denyUnlessAdmin(request);
  if (denied !== null) return denied;
  const { how } = await readBody(request);
  if (how !== 'move' && how !== 'delete') return json(400, { error: 'bad_request' });
  const current = await currentUserFromToken(tokenOf(request));
  const result = await deleteViewer(db, id, how);
  forgetViewers();
  if (!result.ok) return json(result.error === 'not_found' ? 404 : 409, { error: result.error });
  // ファイルはstreamerに消させる。消せなくても行は消えている（残ったファイルは、片づけが1時間後から拾う）
  for (const file of result.captureFiles) {
    await deleteStreamerCapture(getEnv().MIRUNE_STREAMER_URL, file).catch((error: unknown) => {
      console.error(`キャプチャのファイルを消せなかった（${file}）：${String(error)}`);
    });
  }
  const headers =
    current?.id === id
      ? { 'set-cookie': clearViewerCookie(isHttps(request.headers, request.url)) }
      : {};
  return json(200, { ok: true }, headers);
}
