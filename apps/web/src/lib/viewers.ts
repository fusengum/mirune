/**
 * ユーザーのDB側。人の一覧のキャッシュ、マーカーの署名の鍵、PINの確認。
 *
 * PINは4桁の数字で、scryptのハッシュで保存する。守りではない（家族に見られないようにする程度）。
 * DBの`users`と`settings`（`viewers.cookie_key`）を読み書きする。
 *
 * @see docs/design/users.md
 * @module
 */
import { eq, sql } from 'drizzle-orm';
import {
  type Database,
  type Viewer,
  type ViewerColor,
  listViewers,
  readSetting,
  users,
} from '@mirune/shared/db';
import { LoginLimiter, hashPassword, verifyPassword } from './auth';
import { getDb } from './db';
import { newViewerKey } from './viewer-cookie';

/** 画面とAPIに渡す、ユーザーの1人分（PINのハッシュは渡さない） */
export interface ViewerInfo {
  id: number;
  /** 画面に出す名前 */
  name: string;
  color: ViewerColor;
  /** PINを設定しているか */
  hasPin: boolean;
  /** 管理者（docs/design/users.md §20） */
  isAdmin: boolean;
}

/**
 * ユーザーの行から{@link ViewerInfo}を作る（PINのハッシュは含めない）
 *
 * @param row ユーザーの行
 * @returns 画面とAPIに渡す形
 */
export const toViewerInfo = (row: Viewer): ViewerInfo => ({
  id: row.id,
  name: row.displayName,
  color: row.color,
  hasPin: row.pinHash !== null,
  isAdmin: row.role === 'admin',
});

// ---- 一覧のキャッシュ ----

/** 人の一覧をキャッシュする時間（ミリ秒）。断片の1つ1つでも呼ばれるため。足す・変える・消すときは捨てる */
const CACHE_MS = 30_000;
const holder = globalThis as unknown as {
  miruneViewers?: { rows: Viewer[]; expiresAt: number };
  miruneViewerKey?: string;
  miruneViewerLimiter?: LoginLimiter;
};

/**
 * 人の一覧を返す。短い間はキャッシュを使う
 *
 * @param now 現在時刻（ミリ秒）
 * @returns ユーザーの一覧
 */
export async function loadViewers(now: number = Date.now()): Promise<Viewer[]> {
  const hit = holder.miruneViewers;
  if (hit !== undefined && hit.expiresAt > now) return hit.rows;
  const rows = await listViewers(getDb());
  holder.miruneViewers = { rows, expiresAt: now + CACHE_MS };
  return rows;
}

/** 人の一覧のキャッシュを捨てる（足す・変える・消すとき） */
export function forgetViewers(): void {
  delete holder.miruneViewers;
}

// ---- マーカーの鍵 ----

/**
 * マーカーの署名の鍵（設定`viewers.cookie_key`）を読む
 *
 * @param db DB
 * @returns 鍵。まだなければ`null`（マーカーは1つも出していない）
 */
export async function readViewerKey(db: Database = getDb()): Promise<string | null> {
  if (holder.miruneViewerKey !== undefined) return holder.miruneViewerKey;
  const key = await readSetting(db, 'viewers.cookie_key');
  if (key !== null) holder.miruneViewerKey = key;
  return key;
}

/**
 * マーカーの署名の鍵を返す。なければ作る（同時に作っても、先に書かれた鍵が残る）
 *
 * @param db DB
 * @returns 鍵
 * @throws 鍵を作れなかったとき
 */
export async function ensureViewerKey(db: Database = getDb()): Promise<string> {
  const existing = await readViewerKey(db);
  if (existing !== null) return existing;
  const fresh = JSON.stringify(newViewerKey());
  await db.execute(sql`
    insert into settings (key, value) values ('viewers.cookie_key', ${fresh}::jsonb)
    on conflict (key) do update set value = excluded.value, updated_at = now()
    where settings.value = 'null'::jsonb
  `);
  const key = await readSetting(db, 'viewers.cookie_key');
  if (key === null) throw new Error('ユーザーの印の鍵を作れなかった');
  holder.miruneViewerKey = key;
  return key;
}

/** テストで、キャッシュした鍵を捨てる */
export function forgetViewerKey(): void {
  delete holder.miruneViewerKey;
}

// ---- PIN ----

/**
 * PINの間違いの回数の制限。人ごとに5回で1分、そのあと倍（最大15分）。webのプロセスの中だけで数える
 *
 * @returns 制限
 */
export function viewerPinLimiter(): LoginLimiter {
  holder.miruneViewerLimiter ??= new LoginLimiter();
  return holder.miruneViewerLimiter;
}

/**
 * PINをハッシュにする
 *
 * @param pin 4桁のPIN
 * @returns scryptのハッシュ
 */
export const hashPin = (pin: string): Promise<string> => hashPassword(pin);

/** PINの確認の結果。失敗は理由を持つ（`too_many_attempts`は待つ秒数も持つ） */
export type PinVerdict =
  | { ok: true }
  | { ok: false; reason: 'wrong_pin' | 'not_found' }
  | { ok: false; reason: 'too_many_attempts'; retryAfterSec: number };

/**
 * その人のPINが合うか。PINのない人は常に合う。間違いは人ごとに数え、続けて間違えると待たせる
 * （待っている間は、合っていても確かめない）。合えば数え直す
 *
 * @param db DB
 * @param viewerId 確かめる人のID
 * @param pin 入力されたPIN
 * @param now 現在時刻（ミリ秒）
 * @returns 確認の結果
 */
export async function checkViewerPin(
  db: Database,
  viewerId: number,
  pin: string | undefined,
  now: number = Date.now(),
): Promise<PinVerdict> {
  const [row] = await db
    .select({ pinHash: users.pinHash })
    .from(users)
    .where(eq(users.id, viewerId));
  if (row === undefined) return { ok: false, reason: 'not_found' };
  if (row.pinHash === null) return { ok: true };
  const limiter = viewerPinLimiter();
  const key = `viewer:${viewerId}`;
  // 確かめる前に数える。同時に多く届いても、確かめに進むのは上限の回数まで
  const allowed = limiter.reserve(key, now);
  if (!allowed.ok) {
    return { ok: false, reason: 'too_many_attempts', retryAfterSec: allowed.retryAfterSec };
  }
  if (pin === undefined || !/^\d{4}$/.test(pin) || !(await verifyPassword(pin, row.pinHash))) {
    const after = limiter.check(key, now);
    return after.ok
      ? { ok: false, reason: 'wrong_pin' }
      : { ok: false, reason: 'too_many_attempts', retryAfterSec: after.retryAfterSec };
  }
  limiter.succeed(key);
  return { ok: true };
}
