/**
 * ユーザー（`users`の1行が1人）の読み書き。
 *
 * 名前・色・PIN（ハッシュ）・役割・並び順を持つ。PINのハッシュを作る・確かめるのはweb（scrypt。`apps/web/src/lib/auth.ts`）で、
 * ここは行の読み書きと決まりの検査のみ。人数と名前の重なりの確認は、同時の追加・変更でもすり抜けないようロックで直列にする。
 *
 * @see docs/design/users.md §2
 * @see docs/design/users.md §11
 * @module
 */
import { randomUUID } from 'node:crypto';
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import {
  MAX_VIEWERS,
  type UserRole,
  type ViewerColor,
  type ViewerNameProblem,
  viewerNameProblem,
} from '../domain/viewers';
import type { Database } from './client';
import { captures, keepOwners, keeps, users } from './schema';

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
/** usersの1行 */
export type Viewer = typeof users.$inferSelect;

/** 人数と名前の重なりの確認を、同時の追加・変更でもすり抜けないよう直列にするロックの番号 */
const VIEWERS_LOCK = 8_730_001;
const lock = (tx: Tx) => tx.execute(sql`select pg_advisory_xact_lock(${VIEWERS_LOCK})`);

/**
 * ユーザーを、並び順（sort_order、id）の順に返す。
 *
 * @param db 問い合わせ先のDB（トランザクションでもよい）
 * @returns ユーザーの行
 */
export const listViewers = (db: Database | Tx): Promise<Viewer[]> =>
  db.select().from(users).orderBy(asc(users.sortOrder), asc(users.id));

/**
 * ユーザーの追加・変更の結果。失敗の`error`は、名前の問題、`limit`（人数の上限）、`not_found`、
 * `pin_required`（管理者のPINが必須）、`last_admin`（最後の管理者）。
 */
export type ViewerResult =
  | { ok: true; viewer: Viewer }
  | {
      ok: false;
      error: ViewerNameProblem | 'limit' | 'not_found' | 'pin_required' | 'last_admin';
    };

/**
 * ユーザーを足す。8人まで、名前は1〜12文字で重ならない。`pinHash`はあればPINを付ける。管理者（`role: 'admin'`）はPINが必須。
 *
 * @param db 書き込み先のDB
 * @param input 名前、色、PINのハッシュ（PINなしはnull）、役割（省略時は標準ユーザー）
 * @param now 今の時刻。PINを付けた時刻になる
 * @returns 足したユーザー、または失敗の理由
 * @throws 行を作れなかったとき
 */
export async function createViewer(
  db: Database,
  input: { name: string; color: ViewerColor; pinHash: string | null; role?: UserRole },
  now: Date = new Date(),
): Promise<ViewerResult> {
  return db.transaction(async (tx) => {
    await lock(tx);
    const all = await listViewers(tx);
    if (input.role === 'admin' && input.pinHash === null) {
      return { ok: false, error: 'pin_required' } as const;
    }
    if (all.length >= MAX_VIEWERS) return { ok: false, error: 'limit' } as const;
    const problem = viewerNameProblem(
      input.name,
      all.map((v) => v.displayName),
    );
    if (problem !== null) return { ok: false, error: problem } as const;
    const [row] = await tx
      .insert(users)
      .values({
        login: `viewer:${randomUUID()}`,
        displayName: input.name.trim(),
        color: input.color,
        pinHash: input.pinHash,
        role: input.role ?? 'standard',
        pinChangedAt: input.pinHash === null ? null : now,
        sortOrder: all.reduce((max, v) => Math.max(max, v.sortOrder), -1) + 1,
      })
      .returning();
    if (row === undefined) throw new Error('ユーザーの行を作れなかった');
    return { ok: true, viewer: row } as const;
  });
}

/**
 * ユーザーの名前・色・PIN・役割を変える。`pinHash`がundefinedならPINは変えず、nullなら外す。
 * 管理者のPINは外せず（`pin_required`）、PINのない人は管理者にできない。最後の管理者は外せない（`last_admin`）。
 * PINを付けた・変えた・外したときは`pin_changed_at`を進める（その人を覚えていた端末のマーカーが合わなくなる）。
 *
 * @param db 書き込み先のDB
 * @param id ユーザーのid
 * @param input 変える項目（省略した項目は変えない）
 * @param now 今の時刻。PINを変えたときの`pin_changed_at`になる
 * @returns 変えたユーザー、または失敗の理由
 */
export async function updateViewer(
  db: Database,
  id: number,
  input: { name?: string; color?: ViewerColor; pinHash?: string | null; role?: UserRole },
  now: Date = new Date(),
): Promise<ViewerResult> {
  return db.transaction(async (tx) => {
    await lock(tx);
    const all = await listViewers(tx);
    const target = all.find((v) => v.id === id);
    if (target === undefined) return { ok: false, error: 'not_found' } as const;
    const nextRole = input.role ?? target.role;
    const nextPin = input.pinHash === undefined ? target.pinHash : input.pinHash;
    if (nextRole === 'admin' && nextPin === null) {
      return { ok: false, error: 'pin_required' } as const;
    }
    if (
      target.role === 'admin' &&
      nextRole !== 'admin' &&
      all.filter((v) => v.role === 'admin').length <= 1
    ) {
      return { ok: false, error: 'last_admin' } as const;
    }
    if (input.name !== undefined) {
      const problem = viewerNameProblem(
        input.name,
        all.filter((v) => v.id !== id).map((v) => v.displayName),
      );
      if (problem !== null) return { ok: false, error: problem } as const;
    }
    const [row] = await tx
      .update(users)
      .set({
        ...(input.name === undefined ? {} : { displayName: input.name.trim() }),
        ...(input.color === undefined ? {} : { color: input.color }),
        ...(input.role === undefined ? {} : { role: input.role }),
        ...(input.pinHash === undefined ? {} : { pinHash: input.pinHash, pinChangedAt: now }),
      })
      .where(eq(users.id, id))
      .returning();
    if (row === undefined) return { ok: false, error: 'not_found' } as const;
    return { ok: true, viewer: row } as const;
  });
}

/**
 * PINを外す。忘れたときに管理コマンド`viewer pin-off`が使い、管理者も外せる。次に選択するとき、PINの設定を求める。
 *
 * @param db 書き込み先のDB
 * @param id ユーザーのid
 * @param now 今の時刻。`pin_changed_at`になる
 * @returns 外せたらtrue（ユーザーがいなければfalse）
 */
export async function clearViewerPin(
  db: Database,
  id: number,
  now: Date = new Date(),
): Promise<boolean> {
  const rows = await db
    .update(users)
    .set({ pinHash: null, pinChangedAt: now })
    .where(eq(users.id, id))
    .returning({ id: users.id });
  return rows.length > 0;
}

/** 人を消す前に見せる数：その人が残した番組、そのうち保持期間を過ぎていて次の自動削除で消える番組、キャプチャ */
export interface ViewerRecordCounts {
  /** その人が残した番組の数 */
  kept: number;
  /** ほかの誰も残していなくて、保持期間を過ぎている（一緒に消すと、次の自動削除で消える）番組の数 */
  keptExpired: number;
  /** その人のキャプチャの数 */
  captures: number;
}

/**
 * 実体のどれかが期限（expires_at）を過ぎている番組の条件。残すのをやめると次の自動削除で消える。migrate-previewと同じ見方。
 *
 * @param now 期限を過ぎたかどうかの基準の時刻
 * @returns where句に入れるSQLの断片
 */
const expiredMedia = (now: Date) =>
  sql`exists (select 1 from program_media m where m.program_id = ${keepOwners.programId}
    and m.deleted_at is null and m.expires_at < ${now.toISOString()}::timestamptz)`;

/**
 * ユーザーを消す前に見せる数を数える。
 *
 * @param db 問い合わせ先のDB（トランザクションでもよい）
 * @param userId ユーザーのid
 * @param now 保持期間を過ぎたかどうかの基準の時刻。省略時は現在
 * @returns 残した番組、次の自動削除で消える番組、キャプチャの数
 */
export async function countViewerRecords(
  db: Database | Tx,
  userId: number,
  now: Date = new Date(),
): Promise<ViewerRecordCounts> {
  const [kept] = await db
    .select({ n: count() })
    .from(keepOwners)
    .where(eq(keepOwners.userId, userId));
  const [expired] = await db
    .select({ n: count() })
    .from(keepOwners)
    .where(
      and(
        eq(keepOwners.userId, userId),
        expiredMedia(now),
        // ほかの持ち主がいれば、一緒に消しても番組は守られる
        sql`not exists (select 1 from keep_owners o2 where o2.program_id = ${keepOwners.programId}
          and o2.user_id is distinct from ${userId})`,
      ),
    );
  const [shots] = await db.select({ n: count() }).from(captures).where(eq(captures.userId, userId));
  return { kept: kept?.n ?? 0, keptExpired: expired?.n ?? 0, captures: shots?.n ?? 0 };
}

/**
 * {@link deleteViewer}の結果。成功の`captureFiles`は、消したキャプチャのファイルの名前。
 * 失敗の`error`は、`not_found`、`last`（最後の1人）、`last_admin`（最後の管理者）。
 */
export type DeleteViewerResult =
  { ok: true; captureFiles: string[] } | { ok: false; error: 'not_found' | 'last' | 'last_admin' };

/**
 * ユーザーを消す。1人のときは消せない。
 *
 * `move`：その人の持ち主の行とキャプチャを共通（NULL）に移す。`delete`：持ち主の行を消し、持ち主がいなくなった`keeps`の行を
 * 消し、キャプチャの行を消す（消した行のファイルの名前を返す。ファイルはstreamerに消させる）。
 * 視聴の記録・おすすめ・キーワード・毎回残す・再生の設定は、行を消すと一緒に消える（外部キーのcascade）。
 *
 * @param db 書き込み先のDB
 * @param id ユーザーのid
 * @param how `move`は残した番組とキャプチャを共通に移す、`delete`は一緒に消す
 * @returns 消したキャプチャのファイルの名前、または失敗の理由
 */
export async function deleteViewer(
  db: Database,
  id: number,
  how: 'move' | 'delete',
): Promise<DeleteViewerResult> {
  return db.transaction(async (tx): Promise<DeleteViewerResult> => {
    await lock(tx);
    const all = await listViewers(tx);
    if (!all.some((v) => v.id === id)) return { ok: false, error: 'not_found' };
    if (all.length <= 1) return { ok: false, error: 'last' };
    const target = all.find((v) => v.id === id);
    if (target?.role === 'admin' && all.filter((v) => v.role === 'admin').length <= 1) {
      return { ok: false, error: 'last_admin' };
    }
    let captureFiles: string[] = [];
    if (how === 'move') {
      // すでに共通の持ち主がいる番組は、その人の行を消すだけ（NULLどうしは重ねない）
      await tx
        .delete(keepOwners)
        .where(
          and(
            eq(keepOwners.userId, id),
            sql`exists (select 1 from keep_owners o2 where o2.program_id = ${keepOwners.programId} and o2.user_id is null)`,
          ),
        );
      await tx.update(keepOwners).set({ userId: null }).where(eq(keepOwners.userId, id));
      await tx.update(captures).set({ userId: null }).where(eq(captures.userId, id));
    } else {
      const owned = await tx
        .delete(keepOwners)
        .where(eq(keepOwners.userId, id))
        .returning({ programId: keepOwners.programId });
      const programIds = [...new Set(owned.map((row) => row.programId))];
      if (programIds.length > 0) {
        await tx
          .delete(keeps)
          .where(
            and(
              inArray(keeps.programId, programIds),
              sql`not exists (select 1 from keep_owners o where o.program_id = ${keeps.programId})`,
            ),
          );
      }
      const shots = await tx
        .delete(captures)
        .where(eq(captures.userId, id))
        .returning({ fileName: captures.fileName });
      captureFiles = shots.map((row) => row.fileName);
    }
    await tx.delete(users).where(eq(users.id, id));
    return { ok: true, captureFiles };
  });
}
