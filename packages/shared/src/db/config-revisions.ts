/**
 * 設定の反映の版（config_revisions）の作成と読み出し。
 *
 * 設定画面の保存は、mirakc A／Bの設定を作ってここに1行ずつ足し、coordinatorがmirakc-configキューで反映する。
 * 同じ対象のpendingが残っていればsupersededにする（あとから保存したほうが正）。
 *
 * @see docs/design/skeleton.md §3.2
 * @see docs/design/skeleton.md §6.4
 * @module
 */
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { Queryable } from './keep-copy';
import { configRevisions } from './schema';

/** チューナーの用途とmirakcの設定を読んで書く処理（設定の保存、マシンの変更、空いたチューナーを戻す処理）を1つずつ通すadvisory lockのキー */
const TUNER_SETTINGS_LOCK = 873_021;

/**
 * チューナーの設定を読み書きする処理を、1つずつ通すためのロックを取る。
 *
 * トランザクションの先頭で呼ぶ。同じロックを持つ処理が終わる（コミットか巻き戻し）まで待ち、その後に読んだ設定が最新になる。
 * これがないと、同時の保存や午前4時の戻す処理が、互いの変更を知らないまま古い状態から版のYAMLを作る。
 *
 * @param tx ロックを取るトランザクション
 */
export async function lockTunerSettings(tx: Queryable): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${TUNER_SETTINGS_LOCK})`);
}

/** 設定を反映する先のmirakc。Aは全録用、Bは予約・視聴用 */
export type ConfigTarget = 'mirakc_a' | 'mirakc_b';
/** 反映のタイミング。nowは今すぐ、maintenanceはメンテナンス時刻 */
export type ApplyMode = 'now' | 'maintenance';

/** {@link createRevision}に渡す、新しい版の内容 */
export interface NewRevision {
  /** 反映する先 */
  target: ConfigTarget;
  /** 設定ファイル（YAML）の内容 */
  yaml: string;
  /** Aのみ。Bはnull */
  ringPlan: unknown;
  /** Aのチューナー別のmirakcの一覧（TimeshiftLayout）。Bは省くかnull */
  shards?: unknown;
  /** 保存した利用者のid。管理コマンドなど利用者によらないときはnull */
  createdBy: number | null;
  /** 反映のタイミング */
  applyMode: ApplyMode;
  /** 反映する時刻 */
  scheduledAt: Date;
  /** 保存前に利用者へ見せた警告（未変換の番組が消える局など） */
  warnings: string[];
}

/** {@link createRevision}の結果 */
export interface CreatedRevision {
  /** 作った版のid */
  id: number;
  /** 反映する先 */
  target: ConfigTarget;
  /** 反映する時刻 */
  scheduledAt: Date;
  /** supersededにしたpendingの版 */
  supersededIds: number[];
}

/**
 * 設定ファイルの内容のハッシュ（SHA-256の16進数）。
 *
 * @param yaml 設定ファイル（YAML）の内容
 * @returns 16進数のハッシュ
 */
export const configHash = (yaml: string): string => createHash('sha256').update(yaml).digest('hex');

/**
 * 同じ対象のpendingをsupersededにして、新しい版をpendingで作る。
 *
 * @param db 書き込み先のDB
 * @param input 新しい版の内容
 * @returns 作った版と、supersededにした版のid
 * @throws 行を作れなかったとき
 */
export async function createRevision(db: Queryable, input: NewRevision): Promise<CreatedRevision> {
  const pending = await db
    .select({ id: configRevisions.id })
    .from(configRevisions)
    .where(and(eq(configRevisions.target, input.target), eq(configRevisions.status, 'pending')));
  const supersededIds = pending.map((row) => row.id);
  if (supersededIds.length > 0) {
    await db
      .update(configRevisions)
      .set({ status: 'superseded' })
      .where(inArray(configRevisions.id, supersededIds));
  }
  const [row] = await db
    .insert(configRevisions)
    .values({
      target: input.target,
      yaml: input.yaml,
      ringPlan: input.ringPlan,
      shards: input.shards ?? null,
      hash: configHash(input.yaml),
      createdBy: input.createdBy,
      applyMode: input.applyMode,
      scheduledAt: input.scheduledAt,
      status: 'pending',
      warnings: input.warnings,
    })
    .returning({ id: configRevisions.id });
  if (row === undefined) throw new Error('設定の版を作れなかった');
  return { id: row.id, target: input.target, scheduledAt: input.scheduledAt, supersededIds };
}

/** 画面に出す版の要約 */
export interface RevisionSummary {
  /** 版のid */
  id: number;
  /** 反映する先 */
  target: ConfigTarget;
  /** 反映のタイミング */
  applyMode: ApplyMode;
  /** 反映する時刻 */
  scheduledAt: Date | null;
  /** 反映した時刻。まだ反映していなければnull */
  appliedAt: Date | null;
  /** 状態。pendingは反映待ち、supersededはあとの版に置き換えられた */
  status: 'pending' | 'applied' | 'failed' | 'superseded';
  /** 失敗の理由。失敗していなければnull */
  error: string | null;
  /** 保存前に利用者へ見せた警告 */
  warnings: string[];
  /** 版を作った時刻 */
  createdAt: Date;
}

/**
 * 画面に出す版の一覧を、新しい順に返す。pendingはすべて、それ以外はlimit件。
 *
 * @param db 問い合わせ先のDB
 * @param limit pending以外を含めて出す件数。省略時は10
 * @returns 版の要約
 */
export async function listRevisions(db: Queryable, limit = 10): Promise<RevisionSummary[]> {
  const rows = await db
    .select()
    .from(configRevisions)
    .orderBy(desc(configRevisions.id))
    .limit(Math.max(limit, 1) + 10);
  return rows
    .filter((row, index) => row.status === 'pending' || index < limit)
    .map((row) => ({
      id: row.id,
      target: row.target,
      applyMode: row.applyMode,
      scheduledAt: row.scheduledAt,
      appliedAt: row.appliedAt,
      status: row.status,
      error: row.error,
      warnings: Array.isArray(row.warnings) ? (row.warnings as string[]) : [],
      createdAt: row.createdAt,
    }));
}

/** 反映待ち（pending）の版 */
export interface PendingRevision {
  /** 版のid */
  id: number;
  /** 反映する先 */
  target: ConfigTarget;
  /** 設定ファイル（YAML）の内容 */
  yaml: string;
  /** 全録の割り当て（Aのみ。Bはnull） */
  ringPlan: unknown;
  /** チューナー別のmirakcの一覧（Aのみ）。ないときはnull */
  shards: unknown;
  /** 反映のタイミング */
  applyMode: ApplyMode;
}

/**
 * 反映待ち（pending）の版を返す。対象ごとに最新の1つ。
 *
 * @param db 問い合わせ先のDB
 * @returns 反映待ちの版
 */
export async function pendingRevisions(db: Queryable): Promise<PendingRevision[]> {
  const rows = await db
    .select({
      id: configRevisions.id,
      target: configRevisions.target,
      yaml: configRevisions.yaml,
      ringPlan: configRevisions.ringPlan,
      shards: configRevisions.shards,
      applyMode: configRevisions.applyMode,
    })
    .from(configRevisions)
    .where(eq(configRevisions.status, 'pending'))
    .orderBy(desc(configRevisions.id));
  const latest = new Map<ConfigTarget, PendingRevision>();
  for (const row of rows) if (!latest.has(row.target)) latest.set(row.target, row);
  return [...latest.values()];
}

/**
 * 「今すぐ」で保存したとき、この保存で設定が変わらなかった対象の、メンテナンス時刻を待っている反映待ちも、
 * 今すぐ反映する版に加える。加えないと、「今すぐ」を選んで保存しても時刻を待ち続けるため。
 * 加えた版は、作るときに元の反映待ちを置き換える（{@link createRevision}）。すでに今すぐ反映を待っている版はそのまま。
 *
 * @param planned この保存で作る版
 * @param pending いま反映待ちの版
 * @param applyMode この保存の反映のタイミング。`now`でなければ何も加えない
 * @returns 作る版（加えた分を含む）と、加えた数
 */
export function carryPendingRevisions<T extends { target: ConfigTarget; yaml: string }>(
  planned: readonly T[],
  pending: readonly PendingRevision[],
  applyMode: ApplyMode,
): {
  revisions: (T | { target: ConfigTarget; yaml: string; ringPlan: unknown; shards: unknown })[];
  carried: number;
} {
  if (applyMode !== 'now') return { revisions: [...planned], carried: 0 };
  const extra = pending
    .filter((p) => p.applyMode === 'maintenance' && !planned.some((r) => r.target === p.target))
    .map((p) => ({ target: p.target, yaml: p.yaml, ringPlan: p.ringPlan, shards: p.shards }));
  return { revisions: [...planned, ...extra], carried: extra.length };
}
