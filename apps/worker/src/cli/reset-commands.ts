/**
 * 管理コマンド`reset plan`・`reset files`・`reset db`・`reset redis`・`reset verify`。
 * 全録の環境を、初期設定ウィザードが始まる状態に戻す。順番と確認は`deploy/reset/reset.sh`が担い、ここは各ステップの本体。
 * DB、Redis、録画と記録のファイルを消すので、先にweb・worker・全録が止まっていることを確かめる。
 * 画面の言葉の対象外なので、である調（確認の前に見せる一覧plan.linesだけは、利用者が読むのでですます調）。
 *
 * @example
 * ```sh
 * mirune admin reset plan --json
 * mirune admin reset files --yes-delete-all-recordings
 * mirune admin reset verify --expect-users 1
 * ```
 * @see docs/design/reset.md §2.2
 * @module
 */
import { isDeepStrictEqual } from 'node:util';
import { count, countDistinct, desc, eq, isNotNull, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import {
  type Database,
  channels,
  keeps,
  programMedia,
  programs,
  qualityRules,
  readSetting,
  resetDatabase,
  storages,
  tunerHosts,
  tuners,
  users,
  workers,
} from '@mirune/shared/db';
import {
  RESET_KEPT_NAMES_MAX,
  RESET_TRUNCATE_TABLES,
  type ResetPlan,
  builtinEncodeProfiles,
  decideSetupGate,
  defaultSettings,
  formatBytes,
  formatCount,
  formatResetPlanLines,
  resetPlanSchema,
  sanitizeLabel,
} from '@mirune/shared/domain';
import { redisKeys } from '@mirune/shared/queue';
import { listBackups } from '../adapters/pg-backup';
import {
  type ResetCategory,
  type ResetPaths,
  type ResetScan,
  deleteResetTargets,
  scanResetFiles,
  summarizeScan,
} from '../adapters/reset-files';
import { freeBytes } from '../adapters/storage';
import type { AdminCommand } from './args';
import { CommandExit } from './convert-commands';
import { jstDateKey } from '@mirune/shared/domain';

/** 完了したが、確認してほしい点がある（消さずに残したファイル、確かめの外れ）ときの終了コード */
export const EXIT_RESET_ATTENTION = 4;

/** 保存先のパス（環境変数）。登録された保存先とDBの行が指すファイルは、実行のたびにDBから読む */
export type ResetBasePaths = Omit<
  ResetPaths,
  'ringStorages' | 'archiveSweeps' | 'dbFiles' | 'purgeBackups'
>;

/** `reset`コマンドの実行に使うもの */
export interface ResetContext {
  /** DB接続 */
  db: Database;
  /** 1行を標準出力へ出す関数 */
  print: (line: string) => void;
  /** 保存先のパス */
  paths: ResetBasePaths;
  /** Redis。なければredisの段と、coordinatorが動いているかの確認はできない */
  redis?: Pick<Redis, 'flushall' | 'dbsize' | 'exists'> | undefined;
  /** 動いていないことを確かめる先（http://web:3000、mirakc AのURL）。未指定ならその確認をしない */
  webUrl?: string | undefined;
  /** mirakc AのURL。未指定ならその確認をしない */
  mirakcAUrl?: string | undefined;
  /** HTTPの問い合わせ。テストで差し替える */
  fetch?: typeof fetch;
  /**
   * coordinatorのロックが消えるのを待つ上限（ミリ秒）。workerが強制終了されると、ロックは期限（30秒）まで残る。
   * その間も更新されていれば動いている。既定は期限 + 余裕。テストで差し替える
   */
  lockWaitMs?: number;
}

/** coordinatorのロックの期限（30秒）に余裕を足した、ロックが消えるのを待つ上限 */
const COORDINATOR_LOCK_WAIT_MS = 35_000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * coordinatorのロックがある（＝workerが動いている）かを調べる。止めた直後の期限切れを待ってから判断する。
 *
 * @param ctx - 実行に使うもの
 * @returns ロックが残っているならtrue。Redisがなければfalse
 */
async function coordinatorRunning(ctx: ResetContext): Promise<boolean> {
  if (ctx.redis === undefined) return false;
  const deadline = Date.now() + (ctx.lockWaitMs ?? COORDINATOR_LOCK_WAIT_MS);
  let announced = false;
  for (;;) {
    if ((await ctx.redis.exists(redisKeys.coordinatorLock)) === 0) return false;
    if (Date.now() >= deadline) return true;
    if (!announced) {
      ctx.print('workerのロックが残っています。期限が切れるのを待ちます（最長35秒）');
      announced = true;
    }
    await sleep(1000);
  }
}

type PlanCommand = Extract<AdminCommand, { kind: 'reset.plan' }>;
type FilesCommand = Extract<AdminCommand, { kind: 'reset.files' }>;
type VerifyCommand = Extract<AdminCommand, { kind: 'reset.verify' }>;

const UNMATCHED_LIMIT = 50;

// --- 動いていないことの確認 ------------------------------------------------

/**
 * URLが応えるかを調べる。応えたとは、HTTPの応答が返ったこと（状態コードは問わない）。
 *
 * @param doFetch - HTTPの問い合わせの関数
 * @param url - 調べるURL
 * @returns 応えたらtrue。つながらなければfalse
 */
async function probe(doFetch: typeof fetch, url: string): Promise<boolean> {
  try {
    await doFetch(url, { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

/**
 * 消すステップの前に、web・worker（coordinator）・全録（mirakc A）が止まっていることを確かめる。動いていれば中止する。
 *
 * @param ctx - 実行に使うもの
 * @throws {@link CommandExit} どれかが動いているとき
 */
export async function assertStopped(ctx: ResetContext): Promise<void> {
  const doFetch = ctx.fetch ?? fetch;
  const running: string[] = [];
  if (ctx.webUrl !== undefined && (await probe(doFetch, `${ctx.webUrl}/api/health`))) {
    running.push('画面（web）');
  }
  if (await coordinatorRunning(ctx)) running.push('worker（coordinator）');
  if (ctx.mirakcAUrl !== undefined && (await probe(doFetch, `${ctx.mirakcAUrl}/api/version`))) {
    running.push('全録（mirakc A）');
  }
  if (running.length > 0) {
    throw new CommandExit(
      [
        `${running.join('、')}が動いているので、中止した（何も変えていない）。`,
        'この段は単独で実行しない。deploy/reset/reset.sh が、止めてから順に呼ぶ。',
      ].join('\n'),
      1,
    );
  }
}

// --- DBから読む --------------------------------------------------------------

async function scanPaths(
  ctx: ResetContext,
  options: { purgeBackups: boolean; archiveWhole?: boolean; withDatabase?: boolean },
): Promise<ResetPaths> {
  const { db } = ctx;
  const withDatabase = options.withDatabase ?? true;
  const storageRows = withDatabase
    ? await db.select({ kind: storages.kind, path: storages.path }).from(storages)
    : [];
  const dbFiles = new Set<string>();
  if (withDatabase) {
    for (const column of ['path', 'thumbnailPath', 'dataPath'] as const) {
      const rows = await db
        .select({ value: programMedia[column] })
        .from(programMedia)
        .where(isNotNull(programMedia[column]));
      for (const row of rows) if (row.value !== null) dbFiles.add(row.value);
    }
  }
  return {
    ...ctx.paths,
    ringStorages: storageRows.filter((s) => s.kind === 'ring').map((s) => s.path),
    archiveSweeps:
      options.archiveWhole === true
        ? [ctx.paths.archiveRoot]
        : storageRows.filter((s) => s.kind === 'archive').map((s) => s.path),
    dbFiles: [...dbFiles],
    purgeBackups: options.purgeBackups,
  };
}

const jstDate = jstDateKey;

async function placeFree(path: string): Promise<number | null> {
  try {
    return await freeBytes(path);
  } catch {
    return null;
  }
}

// --- plan ---------------------------------------------------------------------

/**
 * 消すものの一覧を作る。何も変えない。
 *
 * @param ctx - 実行に使うもの
 * @param options - `purgeBackups`はバックアップも消す対象に含めるか
 * @returns 消すものの一覧
 */
export async function buildResetPlan(
  ctx: ResetContext,
  options: { purgeBackups: boolean },
): Promise<ResetPlan> {
  const { db } = ctx;
  const one = async (query: Promise<{ n: number }[]>): Promise<number> => (await query)[0]?.n ?? 0;

  const [
    programTotal,
    programsWithMedia,
    recordingNow,
    keptTotal,
    channelTotal,
    hostTotal,
    tunerTotal,
    storageTotal,
    workerTotal,
    ruleTotal,
    userTotal,
  ] = await Promise.all([
    one(db.select({ n: count() }).from(programs)),
    one(db.select({ n: countDistinct(programMedia.programId) }).from(programMedia)),
    one(
      db
        .select({ n: count() })
        .from(programMedia)
        .where(sql`${programMedia.kind} = 'broadcast' and ${programMedia.status} = 'recording'`),
    ),
    one(db.select({ n: count() }).from(keeps)),
    one(db.select({ n: count() }).from(channels)),
    one(db.select({ n: count() }).from(tunerHosts)),
    one(db.select({ n: count() }).from(tuners)),
    one(db.select({ n: count() }).from(storages)),
    one(db.select({ n: count() }).from(workers)),
    one(db.select({ n: count() }).from(qualityRules)),
    one(db.select({ n: count() }).from(users)),
  ]);

  const keptRows = await db
    .select({ startAt: programs.startAt, name: programs.name, channel: channels.name })
    .from(keeps)
    .innerJoin(programs, eq(keeps.programId, programs.id))
    .innerJoin(channels, eq(programs.channelId, channels.id))
    .orderBy(desc(programs.startAt))
    .limit(RESET_KEPT_NAMES_MAX);
  const timeshiftRows = await db
    .select({ name: channels.name })
    .from(channels)
    .where(eq(channels.timeshiftEnabled, true))
    .orderBy(channels.sortOrder, channels.id);
  const webhook = await readSetting(db, 'notify.discord_webhook_url');
  const backups = (await listBackups(ctx.paths.backupDir)).entries.length;

  const scan = await scanResetFiles(await scanPaths(ctx, options));
  const summary = summarizeScan(scan);
  const ringTs = scan.targets.filter((t) => t.category === 'ring' && t.path.endsWith('.ts'));

  const data: Omit<ResetPlan, 'lines'> = {
    programs: programTotal,
    programsWithRecording: programsWithMedia,
    ringStations: ringTs.length,
    ringBytes: ringTs.reduce((sum, t) => sum + t.bytes, 0),
    recordingNow,
    convertedFiles: summary.converted?.files ?? 0,
    convertedBytes: summary.converted?.bytes ?? 0,
    keptPrograms: keptTotal,
    keptCopyFiles: summary.copy?.files ?? 0,
    keptCopyBytes: summary.copy?.bytes ?? 0,
    keptNames: keptRows.map(
      (r) => `${jstDate(r.startAt)} ${sanitizeLabel(r.channel)}\u3000${sanitizeLabel(r.name)}`,
    ),
    keptMore: Math.max(0, keptTotal - keptRows.length),
    timeshiftChannels: timeshiftRows.length,
    timeshiftNames: timeshiftRows.slice(0, 5).map((r) => sanitizeLabel(r.name)),
    channels: channelTotal,
    tunerHosts: hostTotal,
    tuners: tunerTotal,
    storages: storageTotal,
    workers: workerTotal,
    qualityRules: ruleTotal,
    webhookConfigured: webhook !== null,
    users: userTotal,
    backups,
    places: [
      { label: 'ring', path: ctx.paths.ringRoot, freeBytes: await placeFree(ctx.paths.ringRoot) },
      {
        label: 'archive',
        path: ctx.paths.archiveRoot,
        freeBytes: await placeFree(ctx.paths.archiveRoot),
      },
    ],
    unmatched: scan.unmatched.slice(0, UNMATCHED_LIMIT),
    unmatchedCount: scan.unmatched.length,
  };
  return resetPlanSchema.parse({
    ...data,
    lines: formatResetPlanLines(data, { purgeBackups: options.purgeBackups }),
  });
}

/**
 * 消すものの一覧を出力する。何も変えない。
 *
 * @param command - 解析した引数（`json`はJSONで出すか、`purgeBackups`はバックアップも含めるか）
 * @param ctx - 実行に使うもの
 */
export async function resetPlan(command: PlanCommand, ctx: ResetContext): Promise<void> {
  const plan = await buildResetPlan(ctx, { purgeBackups: command.purgeBackups });
  if (command.json) {
    ctx.print(JSON.stringify(plan, null, 2));
    return;
  }
  plan.lines.forEach(ctx.print);
}

// --- files --------------------------------------------------------------------

const CATEGORY_LABEL: Record<ResetCategory, string> = {
  ring: '全録のリング',
  orphan: '全録から外した局のリング',
  converted: '変換済みの番組',
  copy: 'DRのコピー',
  thumbnail: 'サムネイル',
  partial: '書きかけのファイル',
  work: '変換の作業領域',
  hls: '再生の断片',
  log: 'ジョブのログ',
  state: 'mirakcの設定と状態',
  backup: 'バックアップ',
};

function printUnmatched(print: (line: string) => void, unmatched: ResetScan['unmatched']): void {
  const reasons = {
    name: '名前の形が合わない',
    symlink: 'シンボリックリンク',
    outside: '置き場の外',
    kind: '通常のファイルではない',
  } as const;
  for (const item of unmatched.slice(0, UNMATCHED_LIMIT)) {
    print(`  ${item.path}（${reasons[item.reason]}）`);
  }
  if (unmatched.length > UNMATCHED_LIMIT) {
    print(`  ほか${unmatched.length - UNMATCHED_LIMIT}件`);
  }
}

/**
 * 録画と記録のファイルを消す。Miruneの名前の形に合うものだけで、残したファイルは挙げる。
 *
 * @param command - 解析した引数（`purgeBackups`はバックアップも含めるか）
 * @param ctx - 実行に使うもの
 * @throws {@link CommandExit} web・worker・全録が動いているとき、削除できないファイルがあるとき、または削除せずに残したファイルがあるとき
 */
export async function resetFiles(command: FilesCommand, ctx: ResetContext): Promise<void> {
  await assertStopped(ctx);
  const scan = await scanResetFiles(await scanPaths(ctx, { purgeBackups: command.purgeBackups }));
  const total = scan.targets.reduce((sum, t) => sum + t.bytes, 0);
  ctx.print(`削除するファイル：${formatCount(scan.targets.length)}本（${formatBytes(total)}）`);

  const result = await deleteResetTargets(scan);
  for (const [category, entry] of Object.entries(result.byCategory)) {
    ctx.print(
      `  ${CATEGORY_LABEL[category as ResetCategory]}：${formatCount(entry.files)}本（${formatBytes(entry.bytes)}）`,
    );
  }
  ctx.print(
    `削除した：${formatCount(result.removed)}本（${formatBytes(result.bytes)}）、空のディレクトリ${formatCount(result.dirsRemoved)}か所`,
  );

  if (result.failed.length > 0) {
    ctx.print(`削除できなかったファイル：${formatCount(result.failed.length)}本`);
    for (const f of result.failed.slice(0, UNMATCHED_LIMIT)) ctx.print(`  ${f.path}：${f.message}`);
    throw new CommandExit(
      `${result.failed.length}本のファイルを削除できなかった。原因（権限、置き場）を直してから、もう一度実行する`,
      1,
    );
  }
  if (scan.unmatched.length > 0) {
    ctx.print(
      `削除せずに残したファイル：${formatCount(scan.unmatched.length)}件（Miruneが作ったファイルの名前の形に合わない、シンボリックリンク、置き場の外）`,
    );
    printUnmatched(ctx.print, scan.unmatched);
    throw new CommandExit(
      `${scan.unmatched.length}件のファイルを、削除せずに残した（上の一覧。必要なら手動で整理する）`,
      EXIT_RESET_ATTENTION,
    );
  }
}

// --- db -----------------------------------------------------------------------

/**
 * 利用者の表以外を空にし、設定とプロファイルを初期値に戻す。
 *
 * @param ctx - 実行に使うもの
 * @throws {@link CommandExit} web・worker・全録が動いているとき
 */
export async function resetDb(ctx: ResetContext): Promise<void> {
  await assertStopped(ctx);
  const userCount = (await ctx.db.select({ n: count() }).from(users))[0]?.n ?? 0;
  const result = await resetDatabase(ctx.db);
  ctx.print(
    `${result.tables}表を空にし、設定とプロファイルを初期値に戻した（設定${result.settings}件、プロファイル${result.profiles}件）`,
  );
  ctx.print(`利用者${userCount}人は残した`);
}

// --- redis --------------------------------------------------------------------

/**
 * Redisを空にする（キュー、ロック、healthの状態、通知のクールダウン）。定期のジョブはworkerの起動時に登録し直される。
 *
 * @param ctx - 実行に使うもの
 * @throws Redisにつながっていないとき
 * @throws {@link CommandExit} 動いているものがあるとき、またはキーが残ったとき
 */
export async function resetRedis(ctx: ResetContext): Promise<void> {
  if (ctx.redis === undefined)
    throw new Error('REDIS_URLが設定されていないので、Redisを空にできない');
  await assertStopped(ctx);
  await ctx.redis.flushall();
  const left = await ctx.redis.dbsize();
  if (left !== 0) throw new CommandExit(`Redisを空にしたが、キーが${left}件残っている`, 1);
  ctx.print('Redisを空にした（キュー、ロック、healthの状態、通知のクールダウン）');
}

// --- verify -------------------------------------------------------------------

/** 初期状態の確かめの1項目 */
export interface VerifyCheck {
  /** 確かめる項目の名前 */
  name: string;
  /** 合格したか */
  ok: boolean;
  /** 結果の説明 */
  detail: string;
}

/**
 * 初期設定ウィザードが始まる状態か、DBとファイルを確かめる。
 *
 * @param command - 解析した引数（`expectUsers`は残っているはずのユーザーの数）
 * @param ctx - 実行に使うもの
 * @returns 項目ごとの結果と、削除せずに残してあるファイル
 */
export async function verifyReset(
  command: VerifyCommand,
  ctx: ResetContext,
): Promise<{ checks: VerifyCheck[]; unmatched: ResetScan['unmatched'] }> {
  const { db } = ctx;
  const checks: VerifyCheck[] = [];

  // ウィザードが出る判定（webと同じ関数）
  const state = await readSetting(db, 'setup.wizard');
  const timeshift = await db
    .select({ id: channels.id })
    .from(channels)
    .where(eq(channels.timeshiftEnabled, true))
    .limit(1);
  const gate = decideSetupGate({ state, hasTimeshiftChannels: timeshift.length > 0 });
  checks.push({
    name: 'ウィザードが出る判定',
    ok: gate.kind === 'setup' && gate.step === 1,
    detail: gate.kind === 'setup' ? `手順${gate.step}` : gate.kind,
  });

  // 空にした表
  const emptied = RESET_TRUNCATE_TABLES.filter(
    (name) => name !== 'settings' && name !== 'encode_profiles',
  );
  const nonEmpty: string[] = [];
  for (const name of emptied) {
    const rows = await db.execute<{ n: string }>(
      sql.raw(`select count(*)::text as n from "${name}"`),
    );
    if (Number(rows[0]?.n ?? '0') !== 0) nonEmpty.push(name);
  }
  checks.push({
    name: `${emptied.length}表が空`,
    ok: nonEmpty.length === 0,
    detail: nonEmpty.length === 0 ? 'すべて0件' : `空でない表：${nonEmpty.join('、')}`,
  });

  // 設定とプロファイルが初期値
  const defaults = defaultSettings();
  const settingRows = await db.execute<{ key: string; value: unknown }>(
    sql`select key, value from settings`,
  );
  const stored = new Map(settingRows.map((r) => [r.key, r.value]));
  const differing = defaults
    .filter(({ key, value }) => !stored.has(key) || !isDeepStrictEqual(stored.get(key), value))
    .map(({ key }) => key);
  const extra = [...stored.keys()].filter((key) => !defaults.some((d) => d.key === key));
  checks.push({
    name: '設定が初期値',
    ok: differing.length === 0 && extra.length === 0,
    detail:
      differing.length === 0 && extra.length === 0
        ? `${defaults.length}件`
        : `違う：${[...differing, ...extra].join('、')}`,
  });
  const profileRows = await db.execute<{ total: string; builtin: string }>(
    sql`select count(*)::text as total, count(*) filter (where is_builtin)::text as builtin from encode_profiles`,
  );
  const profileTotal = Number(profileRows[0]?.total ?? '0');
  const profileBuiltin = Number(profileRows[0]?.builtin ?? '0');
  checks.push({
    name: 'プロファイルが組み込みのみ',
    ok: profileTotal === builtinEncodeProfiles.length && profileBuiltin === profileTotal,
    detail: `${profileTotal}件（組み込み${profileBuiltin}件）`,
  });

  // 利用者
  const userCount = (await db.select({ n: count() }).from(users))[0]?.n ?? 0;
  if (command.expectUsers !== null) {
    checks.push({
      name: '利用者が残っている',
      ok: userCount === command.expectUsers,
      detail: `${userCount}人（期待${command.expectUsers}人）`,
    });
  }

  // ファイル：変換済みの保存先は全体を調べる（DBの行はもうない）
  const scan = await scanResetFiles(
    await scanPaths(ctx, { purgeBackups: false, archiveWhole: true, withDatabase: false }),
  );
  checks.push({
    name: '録画と記録のファイルが残っていない',
    ok: scan.targets.length === 0,
    detail:
      scan.targets.length === 0
        ? '0本'
        : `${scan.targets.length}本残っている（例：${scan.targets[0]?.path ?? ''}）`,
  });

  return { checks, unmatched: scan.unmatched };
}

/**
 * 初期状態の確かめを出力する。
 *
 * @param command - 解析した引数（`json`はJSONで出すか）
 * @param ctx - 実行に使うもの
 * @throws {@link CommandExit} 初期の状態になっていない点があるとき
 */
export async function resetVerify(command: VerifyCommand, ctx: ResetContext): Promise<void> {
  const { checks, unmatched } = await verifyReset(command, ctx);
  const ok = checks.every((c) => c.ok);
  if (command.json) {
    ctx.print(JSON.stringify({ ok, checks, unmatchedCount: unmatched.length }, null, 2));
  } else {
    for (const c of checks) ctx.print(`${c.ok ? '○' : '×'} ${c.name}：${c.detail}`);
    if (unmatched.length > 0) {
      ctx.print(`（参考）削除せずに残してあるファイル：${unmatched.length}件`);
      printUnmatched(ctx.print, unmatched);
    }
  }
  if (!ok) {
    throw new CommandExit(
      '初期の状態になっていない点がある（上の ×）。もう一度reset.shを実行するか、内容を確認する',
      EXIT_RESET_ATTENTION,
    );
  }
}

/**
 * runCommandから呼ぶ入口。
 *
 * @param command - 解析した`reset`のコマンド
 * @param ctx - 実行に使うもの
 */
export async function runResetCommand(
  command: Extract<
    AdminCommand,
    { kind: 'reset.plan' | 'reset.files' | 'reset.db' | 'reset.redis' | 'reset.verify' }
  >,
  ctx: ResetContext,
): Promise<void> {
  switch (command.kind) {
    case 'reset.plan':
      await resetPlan(command, ctx);
      return;
    case 'reset.files':
      await resetFiles(command, ctx);
      return;
    case 'reset.db':
      await resetDb(ctx);
      return;
    case 'reset.redis':
      await resetRedis(ctx);
      return;
    case 'reset.verify':
      await resetVerify(command, ctx);
      return;
  }
}
