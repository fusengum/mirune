/**
 * 画面からの更新の依頼の処理（設定「Miruneの更新」）。
 *
 * 見込み（update-plan）と実行（update-apply）と元のバージョンへの復元（update-rollback）は`setup_tasks`に行を作るのみで、guardが数秒ごとに取得して、実行役の
 * コンテナで`self-update.sh`を実行する（キューに積まない）。webが渡すのはバージョンと真偽値のみで、取得元のURLは渡さない。
 * 呼び出せるのは管理者のみ（`/api/settings/`配下。`proxy.ts`が標準ユーザーに403で返す）。
 *
 * @see docs/design/release-update.md §7
 * @module
 */
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { type Database, readSettings, setupTasks } from '@mirune/shared/db';
import {
  SKIP_CONVERT_WAIT_PARAM,
  type UpdatePlan,
  type UpdateProgress,
  type UpdateResult,
  type UpdateRollbackState,
  type UpdateTaskKind,
  updatePlanSchema,
  updateProgressSchema,
  updateResultSchema,
  updateTaskKinds,
  updateVersionSchema,
  isWaitingConvert,
} from '@mirune/shared/domain';
import { isUpdatable } from '@mirune/shared/release/version';
import { z } from 'zod';
import { json } from './api';
import { APP_VERSION } from './app-version';
import { getDb } from './db';
import { loadReleaseStatus } from './release-status';
import { baseVersion } from './update-plan';
import { taskOutcome } from './update-screen';

/** 見込みを実行の前提にする時間（ミリ秒）。古い見込みは、取得元やコンテナの状態が変わっていることがある */
export const PLAN_VALID_MS = 60 * 60_000;

/** 画面に渡す更新の作業 */
export interface UpdateTaskView {
  id: number;
  kind: UpdateTaskKind;
  status: 'queued' | 'running' | 'done' | 'failed';
  /** 依頼の更新先（`0.12.0`の形） */
  version: string | null;
  /** 全録の再作成を含めたか（実行のみ。見込みはnull） */
  includeRecording: boolean | null;
  progress: UpdateProgress;
  /** 結果。終わるまでnull */
  result: UpdateResult | null;
  /** 見込み（update-planが完了したときのみ） */
  plan: UpdatePlan | null;
  error: string | null;
  /** 管理者が変換の完了の待機をやめる依頼をした（「待機せずに続行する」） */
  skipConvertWait: boolean;
  createdAt: string;
  finishedAt: string | null;
}

/** 「Miruneの更新」の画面の更新の作業の状態 */
export interface UpdateState {
  /** 待ちか実行中の実行（update-apply・update-rollback）。なければnull */
  active: UpdateTaskView | null;
  /** 最後に終わった実行。なければnull */
  lastApply: UpdateTaskView | null;
  /** 全録の更新が残っている（最後の実行で全録の変更が見つかったが、再作成しなかった） */
  recordingPending: boolean;
  /** 元のバージョンに復元できるときの記録の要約。復元できなければnull */
  rollback: UpdateRollbackState | null;
}

/**
 * `setup_tasks`の行を画面に渡す形にする
 *
 * @param row `setup_tasks`の行（更新の作業）
 * @returns 画面に渡す形
 */
export function toUpdateTaskView(row: typeof setupTasks.$inferSelect): UpdateTaskView {
  const params = row.params as Record<string, unknown>;
  // 復元の作業のバージョンは、戻す先（記録の値のまま）
  const progress = updateProgressSchema.safeParse(row.progress);
  const result = row.result === null ? null : updateResultSchema.safeParse(row.result);
  const parsedResult = result?.success === true ? result.data : null;
  const plan =
    parsedResult?.plan === undefined ? null : updatePlanSchema.safeParse(parsedResult.plan);
  return {
    id: row.id,
    kind: row.kind as UpdateTaskKind,
    status: row.status,
    version: typeof params.version === 'string' ? params.version : null,
    includeRecording: typeof params.includeRecording === 'boolean' ? params.includeRecording : null,
    progress: progress.success ? progress.data : {},
    result: parsedResult === null ? null : { ...parsedResult, plan: undefined },
    plan: plan?.success === true ? plan.data : null,
    error: row.error,
    skipConvertWait: params[SKIP_CONVERT_WAIT_PARAM] === true,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/**
 * 更新の作業を1件読む
 *
 * @param db DB
 * @param id 作業の`id`
 * @param kinds 読む種類（違う種類の作業はnull）
 * @returns 作業。なければnull
 */
export async function loadUpdateTask(
  db: Database,
  id: number,
  kinds: readonly UpdateTaskKind[] = updateTaskKinds,
): Promise<UpdateTaskView | null> {
  const [row] = await db
    .select()
    .from(setupTasks)
    .where(and(eq(setupTasks.id, id), inArray(setupTasks.kind, [...kinds])));
  return row === undefined ? null : toUpdateTaskView(row);
}

/**
 * 待ちか実行中の更新の実行（update-apply・update-rollback）。同時に実行できるのは1件
 *
 * @param db DB
 * @returns 作業。なければnull
 */
export async function loadActiveUpdateTask(db: Database): Promise<UpdateTaskView | null> {
  const [row] = await db
    .select()
    .from(setupTasks)
    .where(
      and(
        inArray(setupTasks.kind, ['update-apply', 'update-rollback']),
        inArray(setupTasks.status, ['queued', 'running']),
      ),
    )
    .orderBy(desc(setupTasks.id))
    .limit(1);
  return row === undefined ? null : toUpdateTaskView(row);
}

/**
 * 画面の更新の作業の状態を読む
 *
 * @param db DB
 * @returns 実行中の作業、最後の結果、残っている全録の更新
 */
export async function loadUpdateState(db: Database): Promise<UpdateState> {
  const active = await loadActiveUpdateTask(db);
  const [last] = await db
    .select()
    .from(setupTasks)
    .where(
      and(
        inArray(setupTasks.kind, ['update-apply', 'update-rollback']),
        inArray(setupTasks.status, ['done', 'failed']),
      ),
    )
    .orderBy(desc(setupTasks.id))
    .limit(1);
  const lastApply = last === undefined ? null : toUpdateTaskView(last);
  // 残っている全録の更新は、最後に終わった実行が完了し、全録の変更を再作成しなかったときのみ。
  // その実行の更新先が今のバージョンでなければ（端末から別のバージョンに更新したなど）、出さない
  const current = baseVersion(APP_VERSION);
  const recordingPending =
    lastApply !== null &&
    lastApply.kind === 'update-apply' &&
    lastApply.result?.outcome !== 'failed' &&
    lastApply.result?.recordingPending === true &&
    current !== null &&
    lastApply.version === current;
  return { active, lastApply, recordingPending, rollback: await loadRollbackState(db) };
}

/**
 * 元のバージョンに復元できるときの記録の要約を読む（update.shが`settings`の`release.rollback`に書く）
 *
 * @param db DBかトランザクション
 * @returns 復元できれば記録の要約、できなければnull
 */
export async function loadRollbackState(
  db: Parameters<typeof readSettings>[0],
): Promise<UpdateRollbackState | null> {
  const [state] = await readSettings(db, ['release.rollback']);
  return state?.available === true ? state : null;
}

/** 見込みの依頼の本文。省略すると、確認で見つかった新しいバージョン */
export const updatePlanRequestSchema = z.object({ version: updateVersionSchema.optional() });

/** 実行の依頼の本文 */
export const updateApplyRequestSchema = z.object({
  version: updateVersionSchema,
  includeRecording: z.boolean(),
  waitConvert: z.boolean(),
  /** 全録を含めるときのみ必須。確認のチェック「録画が中断することを確認しました」 */
  recordingConfirmed: z.literal(true).optional(),
});

/** 復元の依頼の本文 */
export const updateRollbackRequestSchema = z.object({
  /** データベースも戻すか。記録がデータベースを戻す必要があるときは`true`と確認のチェックが必須 */
  restoreDatabase: z.boolean(),
  /** 確認のチェック「変更が失われることを確認しました」。データベースを戻すときのみ必須 */
  databaseConfirmed: z.literal(true).optional(),
  /** 変換中の番組の完了を待機するか。省略は待機する（値を持たない依頼） */
  waitConvert: z.boolean().optional(),
});

/**
 * 依頼の更新先を確かめる。新しいバージョン（確認で見つかったもの）か、今のバージョン（全録のみの再作成）のみ受け付ける
 *
 * @param db DB
 * @param version 依頼の更新先。省略は新しいバージョン
 * @returns 受け付けるバージョン、または断る理由
 */
async function targetVersion(
  db: Database,
  version: string | undefined,
): Promise<{ ok: true; version: string } | { ok: false; status: number; error: string }> {
  const status = await loadReleaseStatus(db);
  if (status.provider === null) return { ok: false, status: 409, error: 'not_configured' };
  const current = baseVersion(status.currentVersion);
  if (current === null) return { ok: false, status: 409, error: 'unknown_version' };
  const newVersion = status.newVersion?.version ?? null;
  const wanted = version ?? newVersion;
  if (wanted === null) return { ok: false, status: 409, error: 'no_new_version' };
  if (wanted !== newVersion && wanted !== current) {
    return { ok: false, status: 409, error: 'unknown_version' };
  }
  const manifest = status.latest?.manifest;
  if (wanted === newVersion && manifest !== undefined && !isUpdatable(current, manifest)) {
    return { ok: false, status: 409, error: 'min_update_from' };
  }
  return { ok: true, version: wanted };
}

/**
 * 更新の実行が、待ちか実行中にあるか
 *
 * @param db DBかトランザクション
 * @returns あればtrue
 */
async function hasActiveApply(db: Pick<Database, 'select'>): Promise<boolean> {
  const rows = await db
    .select({ id: setupTasks.id })
    .from(setupTasks)
    .where(
      and(
        inArray(setupTasks.kind, ['update-apply', 'update-rollback']),
        inArray(setupTasks.status, ['queued', 'running']),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** 更新の行を作るときの、同時の依頼を1つずつにする鍵 */
const LOCK_KEY = sql`hashtext('mirune.update-task')`;

/**
 * 見込みを頼む。待ちか実行中の見込みが同じバージョンにあれば、それを返す。
 *
 * @param request 依頼（本文は`updatePlanRequestSchema`のJSON。省略可）
 * @param userId 頼んだユーザーのID
 * @returns 202（`{ taskId, version }`）、400（`bad_request`）、409（`busy`：更新の実行が終わっていない、
 *   `not_configured`・`no_new_version`・`unknown_version`・`min_update_from`）
 */
export async function handleUpdatePlan(request: Request, userId: number | null): Promise<Response> {
  const text = await request.text().catch(() => '');
  const body = updatePlanRequestSchema.safeParse(text === '' ? {} : safeJson(text));
  if (!body.success) return json(400, { error: 'bad_request' });
  const db = getDb();
  const target = await targetVersion(db, body.data.version);
  if (!target.ok) return json(target.status, { error: target.error });
  const created = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEY})`);
    if (await hasActiveApply(tx)) return null;
    const [existing] = await tx
      .select({ id: setupTasks.id })
      .from(setupTasks)
      .where(
        and(
          eq(setupTasks.kind, 'update-plan'),
          inArray(setupTasks.status, ['queued', 'running']),
          sql`${setupTasks.params}->>'version' = ${target.version}`,
        ),
      )
      .limit(1);
    if (existing !== undefined) return existing.id;
    const [row] = await tx
      .insert(setupTasks)
      .values({
        kind: 'update-plan',
        params: { version: target.version, fromVersion: APP_VERSION },
        createdBy: userId,
      })
      .returning({ id: setupTasks.id });
    return row?.id ?? null;
  });
  if (created === null) return json(409, { error: 'busy' });
  return json(202, { taskId: created, version: target.version });
}

/**
 * 更新の実行を頼む。同じバージョンの見込みが1時間以内に完了していることを前提にする。
 * 全録の再作成を含めるのは、`includeRecording`が`true`で、確認のチェック（`recordingConfirmed`）があるときのみ。
 *
 * @param request 依頼（本文は`updateApplyRequestSchema`のJSON）
 * @param userId 頼んだユーザーのID
 * @returns 202（`{ taskId }`）、400（`bad_request`、`recording_not_confirmed`）、409（`busy`：ほかの更新が待ちか
 *   実行中、`plan_required`：見込みがない、`not_configured`・`no_new_version`・`unknown_version`・`min_update_from`）
 */
export async function handleUpdateApply(
  request: Request,
  userId: number | null,
): Promise<Response> {
  const body = updateApplyRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const { version, includeRecording, waitConvert, recordingConfirmed } = body.data;
  if (includeRecording && recordingConfirmed !== true) {
    return json(400, { error: 'recording_not_confirmed' });
  }
  const db = getDb();
  const target = await targetVersion(db, version);
  if (!target.ok) return json(target.status, { error: target.error });
  const outcome = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEY})`);
    if (await hasActiveApply(tx)) return 'busy' as const;
    const [plan] = await tx
      .select({ id: setupTasks.id })
      .from(setupTasks)
      .where(
        and(
          eq(setupTasks.kind, 'update-plan'),
          eq(setupTasks.status, 'done'),
          sql`${setupTasks.params}->>'version' = ${target.version}`,
          gte(setupTasks.finishedAt, new Date(Date.now() - PLAN_VALID_MS)),
        ),
      )
      .limit(1);
    if (plan === undefined) return 'plan_required' as const;
    const [row] = await tx
      .insert(setupTasks)
      .values({
        kind: 'update-apply',
        params: {
          version: target.version,
          includeRecording,
          waitConvert,
          fromVersion: APP_VERSION,
        },
        createdBy: userId,
      })
      .returning({ id: setupTasks.id });
    return row?.id ?? ('busy' as const);
  });
  if (typeof outcome === 'string') return json(409, { error: outcome });
  return json(202, { taskId: outcome });
}

/**
 * 元のバージョンへの復元を頼む。復元できる記録（`release.rollback`）があるときのみ受け付ける。
 * 記録がデータベースを戻す必要があるときは、`restoreDatabase: true`と確認のチェック（`databaseConfirmed`）が必須。
 * 必要がないときは、データベースには触れない（`restoreDatabase`は`false`として渡す）。
 * `waitConvert: false`なら、workerを置き換える前に変換中の番組の完了を待機しない（省略は待機する）。
 *
 * @param request 依頼（本文は`updateRollbackRequestSchema`のJSON）
 * @param userId 頼んだユーザーのID
 * @returns 202（`{ taskId }`）、400（`bad_request`、`database_not_confirmed`）、409（`busy`：ほかの更新が待ちか
 *   実行中、`no_rollback`：復元できる記録がない）
 */
export async function handleUpdateRollback(
  request: Request,
  userId: number | null,
): Promise<Response> {
  const body = updateRollbackRequestSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const db = getDb();
  const outcome = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEY})`);
    if (await hasActiveApply(tx)) return 'busy' as const;
    const state = await loadRollbackState(tx);
    if (state === null) return 'no_rollback' as const;
    if (
      state.databaseRestore &&
      (!body.data.restoreDatabase || body.data.databaseConfirmed !== true)
    ) {
      return 'database_not_confirmed' as const;
    }
    const [row] = await tx
      .insert(setupTasks)
      .values({
        kind: 'update-rollback',
        params: {
          restoreDatabase: state.databaseRestore,
          waitConvert: body.data.waitConvert ?? true,
          version: state.version,
          fromVersion: APP_VERSION,
        },
        createdBy: userId,
      })
      .returning({ id: setupTasks.id });
    return row?.id ?? ('busy' as const);
  });
  if (outcome === 'database_not_confirmed') return json(400, { error: outcome });
  if (typeof outcome === 'string') return json(409, { error: outcome });
  return json(202, { taskId: outcome });
}

/**
 * 変換の完了の待機をやめて、更新（か復元）を先へ進める依頼を記録する（「待機せずに続行する」）。
 * 実行中の作業の`params`に印を追加するのみで、待機をやめるのは実行役（`update-run.sh`）とupdate.shである。
 * 変換中の番組は、workerを置き換えると中断し、変換待ちになって、新しいworkerが最初から変換する。
 *
 * @param request 依頼（本文は`{ taskId }`のJSON）
 * @returns 202（`{ taskId }`。すでに依頼済みでも同じ）、400（`bad_request`）、409（`not_waiting`：その作業が
 *   変換の完了を待機していない）
 */
export async function handleSkipConvertWait(request: Request): Promise<Response> {
  const body = z
    .object({ taskId: z.number().int().positive() })
    .safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, { error: 'bad_request' });
  const db = getDb();
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(setupTasks)
      .where(
        and(
          eq(setupTasks.id, body.data.taskId),
          inArray(setupTasks.kind, ['update-apply', 'update-rollback']),
        ),
      )
      .for('update');
    if (row === undefined || !isWaitingConvert(toUpdateTaskView(row))) return 'not_waiting';
    await tx
      .update(setupTasks)
      .set({
        params: sql`${setupTasks.params} || ${JSON.stringify({ [SKIP_CONVERT_WAIT_PARAM]: true })}::jsonb`,
      })
      .where(eq(setupTasks.id, row.id));
    return 'ok';
  });
  if (outcome === 'not_waiting') return json(409, { error: outcome });
  return json(202, { taskId: body.data.taskId });
}

/** 終わった更新の結果を、管理者のベルとホームに知らせる期間（ミリ秒）。古い結果は出さない */
export const UPDATE_OUTCOME_NOTICE_MS = 3 * 24 * 60 * 60_000;

/** 管理者に知らせる、最後に終わった更新か復元の結果 */
export interface UpdateOutcome {
  /** 作業の番号（「確認しました」の鍵になる） */
  taskId: number;
  kind: 'update-apply' | 'update-rollback';
  /** done：完了、warning：完了したが確認が必要な項目がある、failed：失敗（自動で復元したときを含む） */
  outcome: 'done' | 'warning' | 'failed';
  /** 更新先か、復元した先のバージョン */
  version: string | null;
  /** 確認が必要な項目の数 */
  warningCount: number;
  /** 更新が失敗し、自動で元のバージョンに復元した。復元した先のバージョン。自動の復元でなければnull */
  autoRolledBackTo: string | null;
}

/**
 * 最後に終わった更新か復元の結果を読む。実行中の作業があるとき、終わってから{@link UPDATE_OUTCOME_NOTICE_MS}を過ぎたときはnull
 *
 * @param db DB
 * @param now 現在時刻（エポックミリ秒）
 * @returns 結果。なければnull
 */
export async function loadLastUpdateOutcome(
  db: Database,
  now: number = Date.now(),
): Promise<UpdateOutcome | null> {
  const [row] = await db
    .select()
    .from(setupTasks)
    .where(inArray(setupTasks.kind, ['update-apply', 'update-rollback']))
    .orderBy(desc(setupTasks.id))
    .limit(1);
  if (row === undefined || (row.status !== 'done' && row.status !== 'failed')) return null;
  if (row.finishedAt === null || now - row.finishedAt.getTime() > UPDATE_OUTCOME_NOTICE_MS) {
    return null;
  }
  return taskOutcome(toUpdateTaskView(row));
}

/**
 * 作業の進み具合と結果を返す（画面が数秒ごとに読む）。`id`がなければ、最後の見込み（見込み）か、
 * 実行中の作業（実行）
 *
 * @param raw 依頼の`?id=`の値。なければnull
 * @param kinds 読む種類
 * @returns 200（作業）、404（`not_found`）
 */
export async function handleUpdateTaskGet(
  raw: string | null,
  kinds: readonly UpdateTaskKind[],
): Promise<Response> {
  const db = getDb();
  if (raw !== null) {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) return json(404, { error: 'not_found' });
    const task = await loadUpdateTask(db, id, kinds);
    return task === null ? json(404, { error: 'not_found' }) : json(200, task);
  }
  const [row] = await db
    .select()
    .from(setupTasks)
    .where(inArray(setupTasks.kind, [...kinds]))
    .orderBy(desc(setupTasks.id))
    .limit(1);
  return row === undefined ? json(404, { error: 'not_found' }) : json(200, toUpdateTaskView(row));
}

/**
 * JSONとして読む。読めなければnull
 *
 * @param text 本文
 * @returns 値
 */
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
