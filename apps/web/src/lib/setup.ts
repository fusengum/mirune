/**
 * 初期設定ウィザードのサーバー側。
 *
 * マシン・チューナー・保存先はそのまま各テーブルに書き、局ごとの全録の設定は下書き（`setup.wizard`）に持つ。
 * 最後の「全録を始める」で、設定画面と同じ保存（{@link saveRecordingSettings}）を通す。
 * 保存先は、インストーラーの保存先そのものを、ウィザードを開いたときに自動で登録する（{@link ensureSetupStorages}）。
 * `/api/setup/*`のroute handlerから呼ばれる。
 *
 * @see docs/design/setup-wizard.md
 * @module
 */
import { and, desc, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  type Database,
  type Queryable,
  setupTasks,
  storages,
  tunerHosts,
  tuners,
  writeSetting,
} from '@mirune/shared/db';
import {
  type SetupState,
  type SetupTaskParams,
  type SetupTaskResult,
  type SetupTaskView,
  LAST_STEP,
  TUNER_ROLE_MODES,
  completeSetup,
  isValidTunerCommand,
  isValidTunerName,
  moveToStep,
  qualityTiers,
  setupDraftSchema,
  setupTaskProgressSchema,
  setupTaskResultSchema,
} from '@mirune/shared/domain';
import type { DetectedDevices } from './detected-devices';
import {
  type CustomCommandPolicy,
  commandsNotAllowed,
  loadCustomCommandPolicy,
} from './custom-command';
import { normalizeDisplayName } from './host-label';
import { loadNotifySettings } from './settings-notify';
import { loadEncodingSettings } from './settings-encoding';
import {
  type RecordingSaveDeps,
  type RecordingSaveResult,
  loadRecordingSettings,
  saveKeepHours,
  saveRecordingSettings,
} from './settings-recording';
import {
  type AutoStorageItem,
  type AutoStorageView,
  type SetupData,
  decideDeploymentPattern,
  draftOf,
} from './setup-plan';
import { readSetupState, writeSetupState } from './setup-state';

export type { SetupData } from './setup-plan';
export { decideDeploymentPattern, draftOf } from './setup-plan';

/**
 * ウィザードの画面に渡すデータを読む
 *
 * @param db DB
 * @param roots 録画先（`ring`）と変換済みの保存先（`archive`）の、インストーラーの保存先のパス
 * @param hostPaths 録画サーバーのホスト側のパス。分からなければ`null`
 * @param detected 検出した機器
 * @param now 現在時刻
 * @returns ウィザードの画面のデータ
 */
export async function loadSetupData(
  db: Database,
  roots: { ring: string; archive: string },
  hostPaths: { ring: string | null; archive: string | null } = { ring: null, archive: null },
  detected: DetectedDevices = { cardReader: null },
  now: Date = new Date(),
): Promise<SetupData> {
  const [state, recording, encoding, notify] = await Promise.all([
    readSetupState(db),
    loadRecordingSettings(db),
    loadEncodingSettings(db, now),
    loadNotifySettings(db),
  ]);
  const scanTask =
    state.draft.scanTaskId === null ? null : await loadSetupTask(db, state.draft.scanTaskId);
  return { state, recording, encoding, notify, scanTask, roots, hostPaths, detected };
}

/* ---------- 手順の位置 ---------- */

/**
 * ウィザードの手順の位置を保存する
 *
 * @param db DB
 * @param step 移る手順の番号
 * @returns 保存した状態
 */
export async function saveStep(db: Database, step: number): Promise<SetupState> {
  const state = moveToStep(await readSetupState(db), step);
  await writeSetupState(db, state);
  return state;
}

/* ---------- マシン ---------- */

/**
 * ネットワーク越しのマシンのURL。httpかhttpsのみ。受信コマンドの中に入るので、URLの中の英数字と`.:/[]@%_~+-`以外
 * （引用符・空白・`\`・`$`・`;`など）を含むものは断る
 */
export const hostBaseUrlSchema = z
  .url({ protocol: /^https?$/ })
  .max(300)
  .regex(/^[A-Za-z0-9.:/[\]@%_~+-]+$/);

/** マシンの登録の入力 */
export const hostCreateSchema = z.object({
  kind: z.enum(['local', 'mirakc', 'mirakurun']),
  displayName: z.string().max(80).nullable().optional(),
  baseUrl: hostBaseUrlSchema.nullable().optional(),
});
export type HostCreate = z.infer<typeof hostCreateSchema>;

/** マシンの更新の入力。指定した項目だけを変える */
export const hostUpdateSchema = z.object({
  displayName: z.string().max(80).nullable().optional(),
  baseUrl: hostBaseUrlSchema.nullable().optional(),
  /** ほかの録画に譲る（初期設定の途中のみ。設定画面は台数の検証と反映の確認を通すchangeで変える） */
  yieldToOthers: z.boolean().optional(),
  /** 復号する場所（初期設定の途中のみ。設定画面はchangeで変える） */
  decodeSetting: z.enum(['auto', 'upstream', 'server']).optional(),
});

/**
 * 内部の名前（mirakcのチューナー名の先頭）を決める。英数字と - のみ。重なれば番号を付ける
 *
 * @param db DB
 * @param base 名前の元
 * @returns 重ならない名前
 */
async function uniqueHostName(db: Database, base: string): Promise<string> {
  const rows = await db.select({ name: tunerHosts.name }).from(tunerHosts);
  const taken = new Set(rows.map((r) => r.name));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i += 1) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${Date.now()}`;
}

/**
 * 登録するマシンの内部の名前の元を作る。このマシンは`local`、ネットワーク越しのマシンはURLのホスト名から
 *
 * @param input マシンの登録の入力
 * @returns 内部の名前の元
 */
function internalNameFor(input: HostCreate): string {
  if (input.kind === 'local') return 'local';
  try {
    const host = new URL(input.baseUrl ?? '').hostname.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const trimmed = host.replace(/^-+|-+$/g, '');
    return trimmed === '' ? 'remote' : trimmed.slice(0, 32);
  } catch {
    return 'remote';
  }
}

/** マシンの登録・更新・削除の結果。失敗は理由を持つ */
export type HostResult =
  | { ok: true; id: number }
  | {
      ok: false;
      error:
        'url_required' | 'url_not_allowed' | 'yield_not_allowed' | 'not_found' | 'has_timeshift';
    };

/**
 * マシンを登録する
 *
 * @param db DB
 * @param input 登録の入力
 * @returns 登録した行の`id`。URLの過不足は`ok: false`
 * @throws 行を作れなかったとき
 */
export async function createHost(db: Database, input: HostCreate): Promise<HostResult> {
  const baseUrl = input.baseUrl ?? null;
  if (input.kind === 'local' && baseUrl !== null) return { ok: false, error: 'url_not_allowed' };
  if (input.kind !== 'local' && baseUrl === null) return { ok: false, error: 'url_required' };
  const name = await uniqueHostName(db, internalNameFor(input));
  const [row] = await db
    .insert(tunerHosts)
    .values({
      name,
      displayName: normalizeDisplayName(input.displayName),
      kind: input.kind,
      baseUrl: baseUrl === null ? null : baseUrl.replace(/\/+$/, ''),
    })
    .returning({ id: tunerHosts.id });
  if (row === undefined) throw new Error('マシンを登録できなかった');
  return { ok: true, id: row.id };
}

/**
 * マシンを更新する。このマシン（`local`）には、URL・譲る設定・復号する場所を設定しない
 *
 * @param db DB
 * @param id マシンの`id`
 * @param input 更新の入力
 * @returns 更新した行の`id`。変えられない指定や、ないマシンは`ok: false`
 */
export async function updateHost(
  db: Database,
  id: number,
  input: z.infer<typeof hostUpdateSchema>,
): Promise<HostResult> {
  const [host] = await db.select().from(tunerHosts).where(eq(tunerHosts.id, id));
  if (host === undefined) return { ok: false, error: 'not_found' };
  if (host.kind === 'local' && input.baseUrl !== undefined && input.baseUrl !== null) {
    return { ok: false, error: 'url_not_allowed' };
  }
  // 優先度を付けるのは、ネットワーク越しのマシンへの受信のみ（このマシンには効かない）
  if (host.kind === 'local' && input.yieldToOthers === true) {
    return { ok: false, error: 'yield_not_allowed' };
  }
  // 録画サーバー自身のチューナーは、いつも録画サーバーで復号する
  if (
    host.kind === 'local' &&
    input.decodeSetting !== undefined &&
    input.decodeSetting !== 'auto'
  ) {
    return { ok: false, error: 'yield_not_allowed' };
  }
  await db
    .update(tunerHosts)
    .set({
      ...(input.displayName === undefined
        ? {}
        : { displayName: normalizeDisplayName(input.displayName) }),
      ...(input.yieldToOthers === undefined ? {} : { yieldToOthers: input.yieldToOthers }),
      ...(input.decodeSetting === undefined || host.kind === 'local'
        ? {}
        : { decodeSetting: input.decodeSetting }),
      ...(input.baseUrl === undefined || host.kind === 'local'
        ? {}
        : { baseUrl: input.baseUrl === null ? null : input.baseUrl.replace(/\/+$/, '') }),
    })
    .where(eq(tunerHosts.id, id));
  return { ok: true, id };
}

/**
 * マシンとそのチューナーを削除する（初期設定の途中のみ。全録に使っている構成では使わない）
 *
 * @param db DB
 * @param id マシンの`id`
 * @returns 削除した行の`id`。ないマシンは`ok: false`
 */
export async function deleteHost(db: Database, id: number): Promise<HostResult> {
  const [host] = await db.select().from(tunerHosts).where(eq(tunerHosts.id, id));
  if (host === undefined) return { ok: false, error: 'not_found' };
  await db.transaction(async (tx) => {
    await tx.delete(tuners).where(eq(tuners.hostId, id));
    await tx.delete(tunerHosts).where(eq(tunerHosts.id, id));
  });
  return { ok: true, id };
}

/* ---------- チューナー ---------- */

/** チューナーの一覧の入力。マシンのチューナーを置き換える */
export const tunerListSchema = z.object({
  preset: z.string().max(40).nullable(),
  tuners: z
    .array(
      z.object({
        name: z.string().min(1).max(32),
        band: z.enum(['gr', 'bs_cs', 'any']),
        role: z.enum(['timeshift', 'reserve', 'unused']),
        /** このマシンのチューナーのみ */
        command: z.string().max(500).nullable(),
        /** ネットワーク越しのチューナーのみ（相手の /api/tuners のindex） */
        remoteIndex: z.number().int().nonnegative().nullable(),
        /** BS・CSのアンテナへ給電する（このマシンのチューナーのみ）。省けば今の値を変えない */
        lnbPower: z.boolean().optional(),
      }),
    )
    .max(32),
});
export type TunerList = z.infer<typeof tunerListSchema>;

/** チューナーの一覧の置き換えの結果。`issues`は画面に出せる文 */
export type TunerListResult =
  { ok: true; count: number } | { ok: false; error: 'not_found' | 'invalid'; issues: string[] };

/**
 * 受信コマンドの手入力の決まり。許していないときは、機種の型どおりか今の値のコマンドだけ通す。
 *
 * @see docs/design/tuner-command.md
 */
export interface TunerCommandRules {
  /** 手入力を許すか */
  policy: Pick<CustomCommandPolicy, 'allowed'>;
  /** いま保存してあるコマンド（チューナーの名前 → コマンド） */
  existing: ReadonlyMap<string, string | null>;
}

/**
 * 受信コマンドの決まりを読む
 *
 * @param db DB
 * @param hostId マシンの`id`
 * @returns 手入力の決まりと、保存してあるコマンド
 */
export async function loadTunerCommandRules(
  db: Queryable,
  hostId: number,
): Promise<TunerCommandRules> {
  const [policy, rows] = await Promise.all([
    loadCustomCommandPolicy(db),
    db
      .select({ name: tuners.name, command: tuners.command })
      .from(tuners)
      .where(eq(tuners.hostId, hostId)),
  ]);
  return { policy, existing: new Map(rows.map((row) => [row.name, row.command])) };
}

/** 手入力を許していないときの、受け付けない受信コマンドの案内（画面に出す文） */
export const COMMAND_NOT_ALLOWED_ISSUE =
  '受信の設定は、検出したチューナーのもののみ利用できます。手動で変更するには、管理コマンドでの許可が必要です';

/**
 * チューナーの一覧を検査する。使えない名前、重なり、受信の設定の不足を、画面に出せる文で返す
 *
 * @param host 対象のマシン
 * @param input 一覧の入力
 * @param rules 受信コマンドの決まり
 * @returns 指摘の文。空なら正しい
 */
export function validateTunerList(
  host: Pick<typeof tunerHosts.$inferSelect, 'kind'>,
  input: TunerList,
  rules: TunerCommandRules,
): string[] {
  const issues: string[] = [];
  const names = new Set<string>();
  for (const t of input.tuners) {
    if (!isValidTunerName(t.name)) issues.push(`${t.name}：名前に使用できない文字がある`);
    if (names.has(t.name)) issues.push(`${t.name}：名前が重なっている`);
    names.add(t.name);
    if (host.kind === 'local') {
      if (t.command === null || !isValidTunerCommand(t.command)) {
        issues.push(`${t.name}：受信コマンドが正しくない`);
      }
    } else if (t.remoteIndex === null) {
      issues.push(`${t.name}：接続先のチューナーの番号がない`);
    }
  }
  if (host.kind === 'local') {
    // 形が正しくないコマンドは、上で案内済み
    const wellFormed = input.tuners.filter(
      (t) => t.command !== null && isValidTunerCommand(t.command),
    );
    for (const name of commandsNotAllowed(rules.policy, wellFormed, rules.existing)) {
      issues.push(`${name}：${COMMAND_NOT_ALLOWED_ISSUE}`);
    }
  }
  return issues;
}

/**
 * チューナーの一覧を書く（名前が同じものは更新、ないものは削除）。検査は済んでいること。トランザクションの中でも使える
 *
 * @param db DBまたはトランザクション
 * @param host 対象のマシン
 * @param hostId マシンの`id`
 * @param input 一覧の入力
 */
export async function writeTunerList(
  db: Queryable,
  host: Pick<typeof tunerHosts.$inferSelect, 'kind'>,
  hostId: number,
  input: TunerList,
): Promise<void> {
  const names = input.tuners.map((t) => t.name);
  if (names.length === 0) {
    await db.delete(tuners).where(eq(tuners.hostId, hostId));
  } else {
    await db.delete(tuners).where(and(eq(tuners.hostId, hostId), notInArray(tuners.name, names)));
  }
  let order = 0;
  for (const t of input.tuners) {
    order += 1;
    const values = {
      hostId,
      name: t.name,
      preset: input.preset,
      band: t.band,
      role: t.role,
      command: host.kind === 'local' ? t.command : null,
      remoteIndex: host.kind === 'local' ? null : t.remoteIndex,
      sortOrder: order,
      ...(host.kind === 'local'
        ? t.lnbPower === undefined
          ? {}
          : { lnbPower: t.lnbPower }
        : { lnbPower: false }),
    };
    await db
      .insert(tuners)
      .values(values)
      .onConflictDoUpdate({ target: [tuners.hostId, tuners.name], set: values });
  }
}

/**
 * マシンのチューナーを一覧で置き換える（初期設定の途中。全録に使っている構成では設定画面の保存を通す）
 *
 * @param db DB
 * @param hostId マシンの`id`
 * @param input 一覧の入力
 * @returns 置き換えた台数。ないマシンと検査に通らない入力は`ok: false`
 */
export async function replaceTuners(
  db: Database,
  hostId: number,
  input: TunerList,
): Promise<TunerListResult> {
  const [host] = await db.select().from(tunerHosts).where(eq(tunerHosts.id, hostId));
  if (host === undefined) return { ok: false, error: 'not_found', issues: [] };
  const issues = validateTunerList(host, input, await loadTunerCommandRules(db, hostId));
  if (issues.length > 0) return { ok: false, error: 'invalid', issues };
  await db.transaction(async (tx) => {
    await writeTunerList(tx, host, hostId, input);
  });
  return { ok: true, count: input.tuners.length };
}

/** チューナーの使い方（全録・予約・使わない）の保存の入力 */
export const rolesSaveSchema = z.object({
  tuners: z.array(
    z.object({ id: z.number().int().positive(), role: z.enum(['timeshift', 'reserve', 'unused']) }),
  ),
  minReserve: z
    .object({ gr: z.number().int().min(0).max(16), bsCs: z.number().int().min(0).max(16) })
    .optional(),
  /** 使い方の決め方。既定はMiruneが自動で決める（`docs/design/settings-rethink.md` §6.3） */
  roleMode: z.enum(TUNER_ROLE_MODES).optional(),
  deployment: z
    .object({
      manageMirakcB: z.boolean(),
      /** 既存のMirakurunを共用（配置パターン4、非推奨） */
      sharedMirakurun: z.boolean(),
    })
    .optional(),
});
export type RolesSave = z.infer<typeof rolesSaveSchema>;

/**
 * チューナーの使い方と、配置のパターンを保存する
 *
 * @param db DB
 * @param input 保存の入力
 */
export async function saveRoles(db: Database, input: RolesSave): Promise<void> {
  const hosts = await db.select({ kind: tunerHosts.kind }).from(tunerHosts);
  await db.transaction(async (tx) => {
    for (const t of input.tuners) {
      await tx.update(tuners).set({ role: t.role }).where(eq(tuners.id, t.id));
    }
    if (input.roleMode !== undefined) await writeSetting(tx, 'tuners.role_mode', input.roleMode);
    if (input.minReserve !== undefined) {
      await writeSetting(tx, 'tuners.min_reserve_gr', input.minReserve.gr);
      await writeSetting(tx, 'tuners.min_reserve_bs_cs', input.minReserve.bsCs);
    }
    if (input.deployment !== undefined) {
      const pattern = decideDeploymentPattern({
        hostKinds: hosts.map((h) => h.kind),
        manageMirakcB: input.deployment.manageMirakcB,
        sharedMirakurun: input.deployment.sharedMirakurun,
      });
      await writeSetting(tx, 'deployment.pattern', pattern);
      await writeSetting(
        tx,
        'deployment.manage_mirakc_b',
        input.deployment.manageMirakcB && pattern !== 4,
      );
    }
  });
}

/* ---------- 作業（検出・確認） ---------- */

/**
 * 作業（検出・確認）の行を、画面に渡す形にする
 *
 * @param row `setup_tasks`の行
 * @returns 画面に渡す形
 */
export function toTaskView(row: typeof setupTasks.$inferSelect): SetupTaskView {
  const progress = setupTaskProgressSchema.safeParse(row.progress);
  const parsed = row.result === null ? null : setupTaskResultSchema.safeParse(row.result);
  const result = parsed?.success === true ? parsed.data : null;
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    progress: progress.success ? progress.data : {},
    // 失敗の種類は結果の列に入る（画面が読む結果とは分ける）
    result: result?.kind === 'failed' ? null : result,
    error: row.error,
    errorKind: result?.kind === 'failed' ? result.reason : null,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/**
 * 作業（検出・確認）を1件読む
 *
 * @param db DB
 * @param id 作業の`id`
 * @returns 作業。なければ`null`
 */
export async function loadSetupTask(db: Queryable, id: number): Promise<SetupTaskView | null> {
  const [row] = await db.select().from(setupTasks).where(eq(setupTasks.id, id));
  return row === undefined ? null : toTaskView(row);
}

/**
 * 最後に終わったカードリーダーの確認を読む（設定「マシンとチューナー」の最初の表示）
 *
 * @param db DB
 * @returns 確認の作業。なければ`null`
 */
export async function loadLastCardReaderCheck(db: Queryable): Promise<SetupTaskView | null> {
  const [row] = await db
    .select()
    .from(setupTasks)
    .where(and(eq(setupTasks.kind, 'check-card-reader'), eq(setupTasks.status, 'done')))
    .orderBy(desc(setupTasks.id))
    .limit(1);
  return row === undefined ? null : toTaskView(row);
}

/** 作業を頼む先 */
export interface TaskDeps {
  /** coordinatorに頼む。積めなければ例外 */
  enqueue: (taskId: number) => Promise<void>;
}

/**
 * 作業の行を作って頼む。頼めなければ行を`failed`にして返す（画面は「頼めなかった」と伝える）
 *
 * @param db DB
 * @param userId 頼んだユーザーの`id`。なければ`null`
 * @param params 作業の種類と引数
 * @param deps 作業を頼む先
 * @returns 作業の`id`と、頼めたか
 * @throws 行を作れなかったとき
 */
export async function createSetupTask(
  db: Database,
  userId: number | null,
  params: SetupTaskParams,
  deps: TaskDeps,
): Promise<{ id: number; enqueued: boolean }> {
  const { kind, ...rest } = params;
  const [row] = await db
    .insert(setupTasks)
    .values({ kind, params: rest, createdBy: userId })
    .returning({ id: setupTasks.id });
  if (row === undefined) throw new Error('作業の行を作れなかった');
  try {
    await deps.enqueue(row.id);
    return { id: row.id, enqueued: true };
  } catch {
    await db
      .update(setupTasks)
      .set({ status: 'failed', error: '録画サーバーに依頼できなかった', finishedAt: new Date() })
      .where(eq(setupTasks.id, row.id));
    return { id: row.id, enqueued: false };
  }
}

/** チャンネルの検出の開始の入力 */
export const scanRequestSchema = z.object({
  /** 取り込む放送にBS・CSを含める（検出はBS・CSのチューナーがあれば常に行う） */
  includeBsCs: z.boolean(),
  /** 調べずに、前の結果から取り込む */
  reuse: z.boolean().optional(),
  /** このマシンのBS・CSのチューナーのアンテナへ給電するか。検出が給電するのはDBの値なので、始める前に書く。省けば変えない */
  lnbPower: z.boolean().optional(),
});

/** チャンネルの検出を始めた結果。動いている検出があるか、チューナーがないときは`ok: false` */
export type ScanStartResult =
  { ok: true; taskId: number; enqueued: boolean } | { ok: false; error: 'no_tuner' | 'running' };

/**
 * チャンネルの検出を始める。動いている検出があれば始めない。下書きに作業の番号を残す
 *
 * @param db DB
 * @param userId 始めたユーザーの`id`。なければ`null`
 * @param input 開始の入力
 * @param deps 作業を頼む先
 * @returns 始めた作業の`id`と、頼めたか。始められないときは理由
 */
export async function startScan(
  db: Database,
  userId: number | null,
  input: z.infer<typeof scanRequestSchema>,
  deps: TaskDeps,
): Promise<ScanStartResult> {
  const state = await readSetupState(db);
  if (state.draft.scanTaskId !== null) {
    const running = await loadSetupTask(db, state.draft.scanTaskId);
    if (running !== null && (running.status === 'queued' || running.status === 'running')) {
      return { ok: false, error: 'running' };
    }
  }
  const tunerRows = await db.select({ role: tuners.role }).from(tuners);
  if (!tunerRows.some((t) => t.role !== 'unused')) return { ok: false, error: 'no_tuner' };
  if (input.lnbPower !== undefined) {
    await db
      .update(tuners)
      .set({ lnbPower: input.lnbPower })
      .where(
        and(
          ne(tuners.band, 'gr'),
          inArray(
            tuners.hostId,
            db.select({ id: tunerHosts.id }).from(tunerHosts).where(eq(tunerHosts.kind, 'local')),
          ),
        ),
      );
  }
  const created = await createSetupTask(
    db,
    userId,
    { kind: 'scan-channels', includeBsCs: input.includeBsCs, reuse: input.reuse ?? false },
    deps,
  );
  await writeSetupState(db, {
    ...state,
    draft: {
      ...state.draft,
      scanBsCs: input.includeBsCs,
      scanLnbPower: input.lnbPower ?? state.draft.scanLnbPower,
      scanTaskId: created.id,
    },
  });
  return { ok: true, taskId: created.id, enqueued: created.enqueued };
}

/* ---------- 下書き ---------- */

/** ウィザードの下書き（局ごとの全録の設定）の保存の入力。指定した項目だけを変える */
export const draftSaveSchema = setupDraftSchema
  .pick({ defaults: true, channels: true })
  .partial()
  .extend({
    keepHoursMode: z.enum(['all', 'pick']).optional(),
    storeMode: z.enum(['convert', 'dr']).optional(),
  });
export type DraftSave = z.infer<typeof draftSaveSchema>;

/**
 * ウィザードの下書きを保存する
 *
 * @param db DB
 * @param input 保存の入力
 * @returns 保存した状態
 */
export async function saveDraft(db: Database, input: DraftSave): Promise<SetupState> {
  const state = await readSetupState(db);
  const next: SetupState = {
    ...state,
    status: state.status === 'completed' ? 'completed' : 'in_progress',
    draft: {
      ...state.draft,
      ...(input.defaults === undefined ? {} : { defaults: input.defaults }),
      ...(input.channels === undefined ? {} : { channels: input.channels }),
      ...(input.keepHoursMode === undefined ? {} : { keepHoursMode: input.keepHoursMode }),
      ...(input.storeMode === undefined ? {} : { storeMode: input.storeMode }),
    },
  };
  await writeSetupState(db, next);
  return next;
}

/* ---------- 保存先 ---------- */

/** 保存先の登録の入力 */
export const storageAddSchema = z.object({
  kind: z.enum(['ring', 'archive']),
  path: z.string().startsWith('/').max(300),
  /** 確認の作業（probe-storage）。完了していれば容量をコピーする */
  taskId: z.number().int().positive(),
  /** 画面で呼ぶ名前（任意）。省けば種類とパスから決める */
  displayName: z.string().max(80).nullable().optional(),
});

/** 保存先を登録した結果。確認が済んでいない・パスが違う・書けない・重複は`ok: false` */
export type StorageAddResult =
  | { ok: true; id: number }
  | { ok: false; error: 'task_not_done' | 'task_mismatch' | 'not_writable' | 'duplicate' };

/**
 * 保存先の内部の名前を作る。種類とパスの末尾から（画面には出さない）
 *
 * @param kind 保存先の種類
 * @param path 保存先のパス
 * @returns 内部の名前
 */
function storageNameFor(kind: 'ring' | 'archive', path: string): string {
  const tail =
    path
      .split('/')
      .filter((p) => p !== '')
      .at(-1) ?? kind;
  return `${kind}-${tail.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(0, 60);
}

/**
 * 確認が済んだ保存先を登録する。確認の作業の結果から容量をコピーする
 *
 * @param db DB
 * @param input 登録の入力
 * @returns 登録した行の`id`。確認が済んでいない、確認したパスと違う、書けない、すでにあるときは`ok: false`
 * @throws 行を作れなかったとき
 */
export async function addStorage(
  db: Queryable,
  input: z.infer<typeof storageAddSchema>,
): Promise<StorageAddResult> {
  const task = await loadSetupTask(db, input.taskId);
  if (task?.status !== 'done' || task.result?.kind !== 'probe-storage') {
    return { ok: false, error: 'task_not_done' };
  }
  const [row] = await db.select().from(setupTasks).where(eq(setupTasks.id, input.taskId));
  const params = row?.params as { storageKind?: string; path?: string } | undefined;
  const path = input.path.replace(/(?<=.)\/+$/, '');
  if (params?.storageKind !== input.kind || params.path?.replace(/(?<=.)\/+$/, '') !== path) {
    return { ok: false, error: 'task_mismatch' };
  }
  const result: Extract<SetupTaskResult, { kind: 'probe-storage' }> = task.result;
  if (!result.writable) return { ok: false, error: 'not_writable' };
  const [existing] = await db
    .select({ id: storages.id })
    .from(storages)
    .where(eq(storages.path, path));
  if (existing !== undefined) return { ok: false, error: 'duplicate' };
  const [created] = await db
    .insert(storages)
    .values({
      name: storageNameFor(input.kind, path),
      displayName: normalizeDisplayName(input.displayName),
      kind: input.kind,
      path,
      totalBytes: result.totalBytes,
      usedBytes: result.usedBytes,
      measuredAt: new Date(),
      enabled: true,
    })
    .returning({ id: storages.id });
  if (created === undefined) throw new Error('保存先を登録できなかった');
  return { ok: true, id: created.id };
}

/**
 * 保存先を削除し、下書きの録画先の選択からも外す
 *
 * @param db DB
 * @param id 保存先の`id`
 * @returns 削除したら`true`
 */
export async function deleteStorage(db: Database, id: number): Promise<boolean> {
  const state = await readSetupState(db);
  const channelsDraft = Object.fromEntries(
    Object.entries(state.draft.channels).map(([key, value]) => [
      key,
      value.ringStorageId === id ? { ...value, ringStorageId: null } : value,
    ]),
  );
  await writeSetupState(db, { ...state, draft: { ...state.draft, channels: channelsDraft } });
  const deleted = await db
    .delete(storages)
    .where(eq(storages.id, id))
    .returning({ id: storages.id });
  return deleted.length > 0;
}

/* ---------- 保存先の自動の登録 ---------- */

const trimPath = (path: string): string => path.replace(/(?<=.)\/+$/, '');

/** 保存先の自動の登録を、1つずつ通すためのロック（Postgresのadvisory lock）の番号。値に意味はない */
const AUTO_STORAGE_LOCK = 873_011;

/**
 * 保存先の確認の作業（probe-storage）のうち、この種類とパスの最後のものを読む
 *
 * @param db DB
 * @param kind 保存先の種類
 * @param path 保存先のパス
 * @returns 確認の作業。なければ`null`
 */
async function latestProbeTask(
  db: Queryable,
  kind: 'ring' | 'archive',
  path: string,
): Promise<SetupTaskView | null> {
  const rows = await db
    .select()
    .from(setupTasks)
    .where(eq(setupTasks.kind, 'probe-storage'))
    .orderBy(desc(setupTasks.id))
    .limit(40);
  const row = rows.find((r) => {
    const params = r.params as { storageKind?: string; path?: string } | null;
    return params?.storageKind === kind && trimPath(params.path ?? '') === path;
  });
  return row === undefined ? null : toTaskView(row);
}

/**
 * 保存先1種類ぶんを、登録済みか確認中かを見て進める。確認を頼むときは、作業の行を作って番号を`created`に足す（頼むのは、行を確定させたあと）
 *
 * @param db DBまたはトランザクション
 * @param userId 頼んだユーザーの`id`。なければ`null`
 * @param kind 保存先の種類
 * @param root インストーラーの保存先のパス
 * @param retry 書けなかった確認をやり直すか
 * @param created 新しく頼む作業の一覧（呼び出し側が受け取る）
 * @returns この種類の状態
 * @throws 作業の行を作れなかったとき
 */
async function ensureOneStorage(
  db: Queryable,
  userId: number | null,
  kind: 'ring' | 'archive',
  root: string,
  retry: boolean,
  created: { kind: 'ring' | 'archive'; taskId: number }[],
): Promise<AutoStorageItem> {
  const [existing] = await db
    .select({ id: storages.id })
    .from(storages)
    .where(and(eq(storages.kind, kind), eq(storages.enabled, true)))
    .limit(1);
  if (existing !== undefined) return { kind, status: 'ready' };
  const path = trimPath(root);
  const task = await latestProbeTask(db, kind, path);
  if (task !== null) {
    if (task.status === 'queued' || task.status === 'running') return { kind, status: 'checking' };
    if (task.status === 'done' && task.result?.kind === 'probe-storage') {
      if (task.result.writable) {
        const added = await addStorage(db, { kind, path, taskId: task.id });
        return { kind, status: added.ok ? 'ready' : 'failed' };
      }
      if (!retry) {
        const reason = task.result.notWritableReason;
        return { kind, status: 'not_writable', ...(reason === undefined ? {} : { reason }) };
      }
    } else if (!retry) {
      return { kind, status: 'failed' };
    }
  }
  const [row] = await db
    .insert(setupTasks)
    .values({
      kind: 'probe-storage',
      params: { storageKind: kind, path },
      createdBy: userId,
    })
    .returning({ id: setupTasks.id });
  if (row === undefined) throw new Error('作業の行を作れなかった');
  created.push({ kind, taskId: row.id });
  return { kind, status: 'checking' };
}

/**
 * 録画先と変換済みの保存先を、インストーラーの保存先そのもの（`roots`。下に`main`などは作らない）で自動で登録する。
 *
 * 何度呼んでもよい：登録済みならそのまま、まだならパスの確認（録画サーバーが作って、書けるかと容量を測る）を頼み、
 * 確認が済んでいれば登録する。書き込めない・確認できないときは、理由を返す（`retry`で確認をやり直す）。
 * 2つの要求が重なっても（画面を2つ開いた、読み直しが重なった）確認を2重に頼まないよう、1つずつ通す。
 *
 * @param db DB
 * @param userId 頼んだユーザーの`id`。なければ`null`
 * @param roots 録画先（`ring`）と変換済みの保存先（`archive`）のパス
 * @param deps 作業を頼む先
 * @param options `retry`を`true`にすると、書けなかった確認をやり直す
 * @returns 種類ごとの状態
 */
export async function ensureSetupStorages(
  db: Database,
  userId: number | null,
  roots: { ring: string; archive: string },
  deps: TaskDeps,
  options: { retry?: boolean } = {},
): Promise<AutoStorageView> {
  const retry = options.retry === true;
  const created: { kind: 'ring' | 'archive'; taskId: number }[] = [];
  const view = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${AUTO_STORAGE_LOCK})`);
    const ring = await ensureOneStorage(tx, userId, 'ring', roots.ring, retry, created);
    const archive = await ensureOneStorage(tx, userId, 'archive', roots.archive, retry, created);
    return { ring, archive };
  });
  // 作業の行を確定させてから、録画サーバーに頼む（頼めなければ、その行を失敗にする）
  for (const { kind, taskId } of created) {
    try {
      await deps.enqueue(taskId);
    } catch {
      await db
        .update(setupTasks)
        .set({ status: 'failed', error: '録画サーバーに依頼できなかった', finishedAt: new Date() })
        .where(eq(setupTasks.id, taskId));
      view[kind] = { kind, status: 'failed' };
    }
  }
  return view;
}

/* ---------- 開始 ---------- */

/** 全録を始めた結果。検証に通らなければ`ok: false`で何も変えない */
export type StartResult =
  | { ok: true; save: Extract<RecordingSaveResult, { ok: true }>; keepHoursUpdated: number }
  | { ok: false; error: 'invalid'; issues: string[] };

/**
 * 全録を始める：下書きを設定画面と同じ保存（検証 → 行の更新 → バージョン → 反映の依頼。今すぐ）に通し、
 * 残す時間帯も保存して、完了のマーカーを付ける。検証に通らなければ何も変えない
 *
 * @param db DB
 * @param userId 始めたユーザーの`id`。なければ`null`
 * @param deps 設定の保存が使う依存
 * @param now 現在時刻
 * @returns 保存の結果と、更新した残す時間帯の件数。検証に通らなければ指摘
 */
export async function startRecording(
  db: Database,
  userId: number | null,
  deps: RecordingSaveDeps,
  now: Date = new Date(),
): Promise<StartResult> {
  const state = await readSetupState(db);
  const recording = await loadRecordingSettings(db);
  const ringStorages = recording.storages.filter((s) => s.kind === 'ring' && s.enabled);
  const onlyRing = ringStorages.length === 1 ? (ringStorages[0]?.id ?? null) : null;
  const channelsInput = recording.channels.map((c) => {
    const d = draftOf(state, c);
    return {
      id: c.id,
      timeshiftEnabled: d.timeshiftEnabled,
      ringDays: d.ringDays,
      quality: qualityTiers.includes(d.quality) ? d.quality : 'standard',
      retentionDays: d.retentionDays,
      ringStorageId: d.timeshiftEnabled ? (d.ringStorageId ?? onlyRing) : d.ringStorageId,
    };
  });
  const result = await saveRecordingSettings(
    db,
    userId,
    {
      tuners: recording.tuners.map((t) => ({ id: t.id, role: t.role })),
      channels: channelsInput,
      applyMode: 'now',
    },
    { ...deps, now: () => now, forceAllTargets: true },
  );
  if (!result.ok) return result;
  // 手順4で選択した番組の残し方（docs/design/dr-store.md §8）。選択していない古い下書きは、今の値のまま
  if (state.draft.storeMode !== null) {
    await writeSetting(db, 'store.mode', state.draft.storeMode);
  }
  const keepHoursUpdated = await saveKeepHours(db, {
    channels: recording.channels.map((c) => ({
      id: c.id,
      keepHoursMask: draftOf(state, c).keepHoursMask,
    })),
  });
  await writeSetupState(db, completeSetup({ ...state, step: LAST_STEP }, now));
  return { ok: true, save: result, keepHoursUpdated };
}

/** 初期設定の完了後に案内する画面のパス */
export const AFTER_SETUP_PATH = '/status';
