/**
 * 初期設定ウィザードの作業（setupキュー）。
 *
 * ペイロードは`setupPayloadSchema`（`@mirune/shared/queue`、`{ taskId }`）。webが`setup_tasks`に行を作ってsetupキューに積み、
 * ここで処理して、進み具合（`progress`）と結果（`result`）を同じ行に書く。行が`queued`でなければ何もしない（`skipped`）ので、
 * 同じジョブが重ねて実行されても作業は1回だけになる。作業の失敗は例外にせず、行を`failed`にして理由を書く（ジョブは成功で終える）。
 *
 * - detect-tuners：このマシンは、全録の仕組みにISDBScannerの一覧を頼む（isdb-scan.ts。全録が動いていてもよい）。
 *   ネットワーク越しのマシン（Mirakurun / mirakc）は /api/tuners を読む。
 * - scan-channels：このマシンは、ISDBScannerでスキャンして（全録と予約録画が動いていないときのみ）Channels.jsonを局の表に取り込む。
 *   ネットワーク越しのマシンは、相手の局の一覧を読んで取り込む。
 * - probe-storage：保存先のディレクトリを作り、容量と空きを測る。ディレクトリは全録の録画先のルート（MIRUNE_RING_ROOT）か
 *   変換済みの保存先のルート（MIRUNE_ARCHIVE_ROOT）の下に限る。
 * - check-card-reader：全録の仕組みのコンテナにカードリーダーの確認を頼み、結果を読む（card-reader.ts）。
 * - read-channels／import-channels：設定画面「マシンと保存先」の「局を取り込む」（channel-import.ts）。
 * - probe-export／add-export：設定の「録画のバックアップ」のフォルダーの確認と、書き出し先の追加（export-add.ts）。
 *
 * @see docs/design/setup-wizard.md §4
 * @module
 */
import { mkdir, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { and, eq, ne } from 'drizzle-orm';
import { importServices, setupTasks, tunerHosts, tuners } from '@mirune/shared/db';
import {
  STORAGE_MARKER_LABELS,
  isGuardTaskKind,
  type SetupFailureReason,
  exportTargetCreateSchema,
  type SetupTaskParams,
  type SetupTaskProgress,
  type SetupTaskResult,
  setupTaskParamsSchema,
} from '@mirune/shared/domain';
import {
  type DecodeProbeResult,
  type MirakcService,
  type RemoteHostProbe,
  RemoteHostError,
  probeRemoteHost,
  probeStreamDecode,
  remoteTunerPriorityOf,
} from '@mirune/shared/mirakc';
import { isInsideRoot } from '@mirune/shared/paths';
import { jobIds } from '@mirune/shared/queue';
import { enqueueChannelAccess, noteCardReaderResult } from './channel-access';
import { ExportAddError, addExportTargetConfirmed, probeExportFolders } from './export-add';
import type { Deps } from './deps';
import { checkCardReader } from './card-reader';
import { timeshiftChannelsOnHost } from './host-health';
import { importChannels, readChannels, readHostServices } from './channel-import';
import {
  type LastScan,
  SetupFailure,
  listIsdbTuners,
  readLastScan,
  runLocalScan,
} from './isdb-scan';
import { recordStorageBaseline } from './storage-mounts';

/** 作業の待ち時間の調整。省いた項目は各作業の既定値になる（テストで短くする） */
export interface SetupTaskOptions {
  /** 検出の結果を読む間隔（ミリ秒） */
  pollMs?: number;
  /** 検出（スキャン）の上限（ミリ秒。省けば15分） */
  scanTimeoutMs?: number;
  /** 一覧（チューナーの確認）の上限（ミリ秒。省けば90秒） */
  listTimeoutMs?: number;
  /** 録画の仕組みが要求を受けるまでの上限（ミリ秒。省けば60秒） */
  pickupTimeoutMs?: number;
  /** カードリーダーの確認の結果を読む間隔（ミリ秒） */
  cardReaderPollMs?: number;
  /** カードリーダーの確認の結果を待つ上限（ミリ秒） */
  cardReaderTimeoutMs?: number;
}

/** 作業1件の処理結果（ジョブの戻り値） */
export interface SetupTaskSummary {
  /** `setup_tasks`の行のID */
  taskId: number;
  /** `skipped`は、行がない、または`queued`でない（すでに処理した）ことを表す */
  outcome: 'done' | 'failed' | 'skipped';
  /** `failed`・`skipped`の理由（`missing`、行の状態、`invalid_params`、エラーのメッセージ） */
  reason?: string;
}

/**
 * `setup_tasks`の1行を処理する。進み具合と結果は同じ行に書く。
 *
 * @param deps coordinatorの依存
 * @param taskId 処理する`setup_tasks`の行のID
 * @param options 待ち時間の調整
 * @returns 処理の結果。失敗も例外にせず`failed`で返す
 */
export async function runSetupTask(
  deps: Deps,
  taskId: number,
  options: SetupTaskOptions = {},
): Promise<SetupTaskSummary> {
  const { db, log, now } = deps;
  const [task] = await db.select().from(setupTasks).where(eq(setupTasks.id, taskId));
  if (task === undefined) return { taskId, outcome: 'skipped', reason: 'missing' };
  if (task.status !== 'queued') return { taskId, outcome: 'skipped', reason: task.status };
  // ディスクの作業と更新の作業はguardが取得して実行する（docs/design/disk-wizard.md §3.1、docs/design/release-update.md §7.1）。
  // 誤って積まれても触れない
  if (isGuardTaskKind(task.kind)) return { taskId, outcome: 'skipped', reason: 'guard' };
  const parsed = setupTaskParamsSchema.safeParse({ kind: task.kind, ...(task.params as object) });
  if (!parsed.success) {
    await finish(db, taskId, { status: 'failed', error: '入力の形が違う' }, now());
    return { taskId, outcome: 'failed', reason: 'invalid_params' };
  }
  const params = parsed.data;
  await db
    .update(setupTasks)
    .set({ status: 'running', progress: { phase: 'waiting' } satisfies SetupTaskProgress })
    .where(eq(setupTasks.id, taskId));
  const progress = async (value: SetupTaskProgress) => {
    await db.update(setupTasks).set({ progress: value }).where(eq(setupTasks.id, taskId));
  };

  try {
    const result = await run(deps, params, progress, options, { createdBy: task.createdBy });
    await finish(db, taskId, { status: 'done', result }, now());
    log.info({ taskId, kind: params.kind }, '初期設定の作業を終えた');
    if (result.kind === 'check-card-reader') {
      // 結果を書いたあとに積む（確かめのジョブは、最後の確認の結果からカードのマーカーを作る）
      await noteCardReaderResult(deps, result).catch((error: unknown) => {
        log.warn({ err: error }, 'カードの変化を確かめられなかった');
      });
    }
    return { taskId, outcome: 'done' };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await finish(
      db,
      taskId,
      {
        status: 'failed',
        error: reason,
        failure: error instanceof SetupFailure ? error.reason : undefined,
      },
      now(),
    );
    log.warn({ taskId, kind: params.kind, reason }, '初期設定の作業に失敗した');
    return { taskId, outcome: 'failed', reason };
  }
}

/**
 * 作業の行を終わりの状態（`done`または`failed`）にして、結果か失敗の理由を書く。
 *
 * @param db DB
 * @param taskId `setup_tasks`の行のID
 * @param value 終わりの状態と、結果または失敗の理由・種類
 * @param at 終わった時刻
 */
async function finish(
  db: Deps['db'],
  taskId: number,
  value:
    | { status: 'done'; result: SetupTaskResult }
    | { status: 'failed'; error: string; failure?: SetupFailureReason | undefined },
  at: Date,
): Promise<void> {
  await db
    .update(setupTasks)
    .set(
      value.status === 'done'
        ? { status: 'done', result: value.result, error: null, finishedAt: at }
        : {
            status: 'failed',
            error: value.error,
            // 失敗の種類。画面は文でなく種類で見分ける
            result:
              value.failure === undefined
                ? null
                : ({ kind: 'failed', reason: value.failure } satisfies SetupTaskResult),
            finishedAt: at,
          },
    )
    .where(eq(setupTasks.id, taskId));
}

/**
 * 作業の種類ごとの処理に振り分ける。
 *
 * @param deps coordinatorの依存
 * @param params 作業の種類と入力
 * @param progress 進み具合を書く関数
 * @param options 待ち時間の調整
 * @param context 作業を作った利用者（`null`は不明）
 * @returns 作業の結果
 */
async function run(
  deps: Deps,
  params: SetupTaskParams,
  progress: (value: SetupTaskProgress) => Promise<void>,
  options: SetupTaskOptions,
  context: { createdBy: number | null },
): Promise<SetupTaskResult> {
  switch (params.kind) {
    case 'detect-tuners':
      return detectTuners(deps, params.hostId, progress, options);
    case 'scan-channels':
      return scanChannels(deps, params, progress, options);
    case 'probe-storage':
      return probeStorage(deps, params.storageKind, params.path, progress, {
        mountExpected: params.mountExpected === true,
      });
    case 'read-channels':
      await progress({ phase: 'reading' });
      return readChannels(deps, params.hostId, params.source, {
        progress,
        ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
        ...(options.scanTimeoutMs === undefined ? {} : { scanTimeoutMs: options.scanTimeoutMs }),
        ...(options.pickupTimeoutMs === undefined
          ? {}
          : { pickupTimeoutMs: options.pickupTimeoutMs }),
      });
    case 'import-channels':
      await progress({ phase: 'importing' });
      return importChannels(deps, params.hostId, params.types, context, params.source, {
        progress,
        ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
        ...(options.scanTimeoutMs === undefined ? {} : { scanTimeoutMs: options.scanTimeoutMs }),
        ...(options.pickupTimeoutMs === undefined
          ? {}
          : { pickupTimeoutMs: options.pickupTimeoutMs }),
      });
    case 'probe-export':
      await progress({ phase: 'checking' });
      return probeExport(deps);
    case 'add-export':
      await progress({ phase: 'checking' });
      return addExport(deps, params.target);
    case 'check-card-reader':
      await progress({ phase: 'checking' });
      return checkCardReader(deps, {
        ...(options.cardReaderPollMs === undefined ? {} : { pollMs: options.cardReaderPollMs }),
        ...(options.cardReaderTimeoutMs === undefined
          ? {}
          : { timeoutMs: options.cardReaderTimeoutMs }),
      });
    case 'disk-list':
    case 'disk-format':
    case 'disk-mount':
      // runSetupTaskが先に除くので、ここには来ない
      throw new Error('ディスクの作業はguardが実行する');
  }
}

/** 追加できない理由と、作業の失敗の種類の対応 */
const EXPORT_FAILURES: Record<ExportAddError['problem'], SetupFailureReason> = {
  not_found: 'export_not_found',
  registered: 'export_registered',
  unmounted: 'export_unmounted',
  other_mirune: 'export_other_mirune',
  write_failed: 'export_write',
};

/**
 * 書き出し用の置き場所の直下のフォルダーを確かめる。置き場所がない構成では、空の一覧を返す。
 *
 * @param deps coordinatorの依存
 * @returns フォルダーごとの確認の結果
 */
async function probeExport(deps: Deps): Promise<SetupTaskResult> {
  if (deps.exportTargets === undefined)
    return { kind: 'probe-export', available: false, folders: [] };
  const folders = await probeExportFolders(deps.db, deps.exportTargets, deps.installId ?? '');
  return { kind: 'probe-export', available: true, folders };
}

/**
 * 書き出し先を追加し、突き合わせを早める（すでにある番組を積む）。
 *
 * @param deps coordinatorの依存
 * @param input 追加の入力（検査済み）
 * @returns 追加した書き出し先の番号
 * @throws {SetupFailure} 置き場所がない、フォルダーが見つからない・登録済み、確認していない注意がある、目印を書けないとき
 */
async function addExport(
  deps: Deps,
  input: Extract<SetupTaskParams, { kind: 'add-export' }>['target'],
): Promise<SetupTaskResult> {
  if (deps.exportTargets === undefined) {
    throw new SetupFailure('export_unavailable', '書き出し用の置き場所がない（MIRUNE_EXPORT_DIR）');
  }
  try {
    const target = await addExportTargetConfirmed(
      deps.db,
      deps.exportTargets,
      deps.installId ?? '',
      exportTargetCreateSchema.parse(input),
      deps.now(),
    );
    deps.log.info({ targetId: target.id, dir: target.dir }, '書き出し先を追加した');
    await deps.queues.reconcile
      .add('reconcile', { recorder: null }, { jobId: jobIds.reconcile(null), delay: 2_000 })
      .catch((error: unknown) => {
        deps.log.warn({ err: error }, '突き合わせの合図を積めなかった');
      });
    return { kind: 'add-export', targetId: target.id };
  } catch (error) {
    if (error instanceof ExportAddError) {
      throw new SetupFailure(EXPORT_FAILURES[error.problem], error.message);
    }
    throw error;
  }
}

/**
 * Mirakurun / mirakcの /api/tuners を読む。受信できる放送はtypesから決める。
 *
 * @param deps coordinatorの依存
 * @param hostId 対象のマシン（`tuner_hosts`）のID
 * @param progress 進み具合を書く関数
 * @param options 待ち時間の調整
 * @returns 見つかったチューナーと、復号の判定
 * @throws マシンが未登録、接続先のURLがない、または相手に接続できないとき
 */
async function detectTuners(
  deps: Deps,
  hostId: number,
  progress: (value: SetupTaskProgress) => Promise<void>,
  options: SetupTaskOptions,
): Promise<SetupTaskResult> {
  const [host] = await deps.db.select().from(tunerHosts).where(eq(tunerHosts.id, hostId));
  if (host === undefined) throw new Error('マシンが登録されていない');
  if (host.kind === 'local') return detectLocalTuners(deps, progress, options);
  if (host.baseUrl === null) throw new Error('接続先のURLがない');
  await progress({ phase: 'reading' });
  // URLを足すだけの経路（docs/design/tuner-pc.md §2）：ソフトとバージョン、使えるチューナー、復号の場所、ほかの利用者を読む
  let probe: RemoteHostProbe;
  try {
    probe = await probeRemoteHost(host.baseUrl);
  } catch (error) {
    if (error instanceof RemoteHostError) throw new Error(error.message);
    throw error;
  }
  // 復号する場所の自動の判定。無料の放送を数秒受ける。判定できなければ前の結果を残す
  await progress({ phase: 'checking' });
  const decodeProbe: DecodeProbeResult =
    probe.tuners.usable.length === 0
      ? { result: 'unknown', channel: null }
      : await (deps.probeStreamDecode ?? probeStreamDecode)(host.baseUrl, {
          priority: remoteTunerPriorityOf(host, { remoteTunerPriority: 0 }),
          preferChannels: await timeshiftChannelsOnHost(deps, hostId),
        });
  const checkedAt = deps.now();
  if (decodeProbe.result !== 'unknown') {
    await deps.db
      .update(tunerHosts)
      .set({ decodeDetected: decodeProbe.result, decodeCheckedAt: checkedAt })
      .where(eq(tunerHosts.id, hostId));
  }
  return {
    kind: 'detect-tuners',
    tuners: probe.tuners.usable.map((t) => ({
      index: t.index,
      name: t.name,
      types: t.types,
      band: t.band,
    })),
    software: probe.software,
    version: probe.version,
    decode: probe.decode,
    decodeProbe: { ...decodeProbe, checkedAt: checkedAt.toISOString() },
    skipped: probe.tuners.skipped,
    busy: probe.tuners.busy,
  };
}

/**
 * このマシンのチューナー（ISDBScannerの一覧）を調べる。選局しないので、全録が動いていてもよい。見つからなかった（確認できて0本）と
 * 確認できなかった（録画の仕組みが応答しない、ツールが動かなかった）は、failureの種類で分ける。
 *
 * @param deps coordinatorの依存
 * @param progress 進み具合を書く関数
 * @param options 待ち時間の調整
 * @returns 見つかったチューナー。0本のときは`failure: 'not_found'`、確認できなかったときは`'unverifiable'`
 */
async function detectLocalTuners(
  deps: Deps,
  progress: (value: SetupTaskProgress) => Promise<void>,
  options: SetupTaskOptions,
): Promise<SetupTaskResult> {
  await progress({ phase: 'reading' });
  let found;
  try {
    found = await listIsdbTuners(deps, {
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
      ...(options.listTimeoutMs === undefined ? {} : { timeoutMs: options.listTimeoutMs }),
      ...(options.pickupTimeoutMs === undefined
        ? {}
        : { pickupTimeoutMs: options.pickupTimeoutMs }),
    });
  } catch (error) {
    if (error instanceof SetupFailure && error.reason === 'unverifiable') {
      return { kind: 'detect-tuners', tuners: [], failure: 'unverifiable' };
    }
    throw error;
  }
  return {
    kind: 'detect-tuners',
    tuners: found.map((t, index) => ({
      index,
      name: t.model,
      types: t.band === 'gr' ? ['GR'] : t.band === 'bs_cs' ? ['BS', 'CS'] : ['GR', 'BS', 'CS'],
      band: t.band,
      device: t.device,
      busy: t.busy,
      driver: t.driver,
    })),
    ...(found.length === 0 ? { failure: 'not_found' as const } : {}),
  };
}

/**
 * 取り込む放送の種類を決める。
 *
 * @param includeBsCs 「BS・CSの局も使う」を選んだか
 * @returns 選んだときだけBS・CSを含める
 */
const typesToImport = (includeBsCs: boolean) =>
  includeBsCs ? (['GR', 'BS', 'CS'] as const) : (['GR'] as const);

/**
 * 局を調べて取り込む（docs/design/isdb-scanner.md §4.3）。このマシンは、ISDBScannerでスキャンして（全録・録画・予約録画が
 * 動いていないときのみ。reuseなら調べずに前の結果から）局の表に入れる。ネットワーク越しのマシンは、相手の局の一覧を読んで入れる。
 * BS・CSは調べられれば常に調べ、結果に残す。取り込むのは「BS・CSの局も使う」を選んだときのみ。
 *
 * @param deps coordinatorの依存
 * @param params 作業の入力（前の結果を使うか、BS・CSを取り込むか）
 * @param progress 進み具合を書く関数
 * @param options 待ち時間の調整
 * @returns 見つかった局の数と、取り込んだ数
 * @throws {@link SetupFailure} 前の結果がない、登録できない、受信できた局がないとき
 */
async function scanChannels(
  deps: Deps,
  params: Extract<SetupTaskParams, { kind: 'scan-channels' }>,
  progress: (value: SetupTaskProgress) => Promise<void>,
  options: SetupTaskOptions,
): Promise<SetupTaskResult> {
  const { db } = deps;
  const hosts = await db.select().from(tunerHosts);
  const localHost = hosts.find((h) => h.kind === 'local');
  const services: MirakcService[] = [];
  let lastScan: LastScan | null = null;

  if (localHost !== undefined) {
    const usable = await db
      .select({ id: tuners.id })
      .from(tuners)
      .where(and(eq(tuners.hostId, localHost.id), ne(tuners.role, 'unused')))
      .limit(1);
    if (params.reuse === true) {
      lastScan = await readLastScan(deps);
      if (lastScan === null) {
        throw new SetupFailure('no_previous_result', '前の検出の結果がない');
      }
    } else if (usable.length > 0) {
      lastScan = await runLocalScan(deps, progress, options);
    }
    if (lastScan !== null) services.push(...lastScan.services);
  }

  // ネットワーク越しのマシン：相手の局の一覧を読む（調べない）
  for (const host of hosts.filter((h) => h.kind !== 'local')) {
    await progress({ phase: 'reading' });
    services.push(...(await readHostServices(deps, host.id)));
  }

  await progress({ phase: 'importing' });
  let imported;
  try {
    imported = await importServices(db, services, null, {
      types: typesToImport(params.includeBsCs === true),
    });
  } catch (error) {
    // DBの文をそのまま画面に出さない（理由はログに残す）
    deps.log.error({ err: error }, '受信できた局を登録できなかった');
    throw new SetupFailure('import_failed', '受信できた局を登録できなかった');
  }
  if (imported.length === 0) {
    throw new SetupFailure(
      'no_channels',
      '受信できた局がなかった（アンテナとチューナーの接続を確認する）',
    );
  }
  const found = { GR: 0, BS: 0, CS: 0 };
  const withServices = new Set<string>();
  for (const c of imported) {
    found[c.type] += 1;
    withServices.add(`${c.type}${c.channel}`);
  }
  // BS・CSの局があれば、全録の局を選ぶ前に有料の局を見られるかを確かめる（docs/design/paid-channels-remote-card.md §2.3）
  if (found.BS + found.CS > 0) await enqueueChannelAccess(deps, 'import');
  return {
    kind: 'scan-channels',
    found,
    channelsWithServices: [...withServices],
    importedCount: imported.length,
    lastScan: lastScan?.summary ?? null,
  };
}

/**
 * 書き込めない理由を、エラーのコードから決める。
 *
 * @param error 書き込みで起きたエラー
 * @returns 権限がなければ`permission`、読み取り専用なら`read_only`。ほかのエラーなら`null`
 */
function notWritableReasonOf(error: unknown): 'permission' | 'read_only' | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'EACCES' || code === 'EPERM') return 'permission';
  if (code === 'EROFS') return 'read_only';
  return null;
}

/**
 * パス、またはその一番近い親のうち、いま在るものを返す。
 *
 * @param path 調べるパス
 * @returns 在るパス。どこにもなければルート
 */
async function nearestExisting(path: string): Promise<string> {
  let p = path;
  for (;;) {
    try {
      await stat(p);
      return p;
    } catch {
      const parent = dirname(p);
      if (parent === p) return p;
      p = parent;
    }
  }
}

/**
 * 画面から追加したディスクのマウント先が、このコンテナの中で別のファイルシステムとして見えることを確かめる。
 * 見えないまま確認を進めると、親のディスクの上にディレクトリを作って録画してしまうため、ディレクトリは作らない。
 *
 * @param path マウント先（コンテナの中のパス）
 * @throws {@link SetupFailure} `disk_not_visible`：ディレクトリがない、または親と同じファイルシステムのとき
 * @see docs/design/disk-wizard.md §5.5
 */
async function assertSeparateMount(path: string): Promise<void> {
  const [self, parent] = await Promise.all([
    stat(path).catch(() => null),
    stat(dirname(path)).catch(() => null),
  ]);
  if (self === null || !self.isDirectory() || parent === null || self.dev === parent.dev) {
    throw new SetupFailure('disk_not_visible', `${path} は、別のディスクとして見えていない`);
  }
}

/**
 * 保存先のディレクトリを作って容量と空きを測る。ルートの外は拒む。権限がない・読み取り専用で作れないときは、失敗にせず
 * 「書き込めない」とその理由を返す（画面が、持ち主を直すよう案内できるように。容量は在る一番近い親で測る）。
 *
 * @param deps coordinatorの依存
 * @param kind 保存先の種類（全録の録画先か、変換済みの保存先）
 * @param path 作るディレクトリ
 * @param progress 進み具合を書く関数
 * @param opts 画面から追加したディスクの確認か
 * @param opts.mountExpected 真なら、作らずに、別のファイルシステムとして見えることを確かめる（docs/design/disk-wizard.md §5.5）
 * @returns 容量、空き、書き込めるか（書き込めない理由つき）
 * @throws ルートの外、ディスクが外れている、作れない、またはマウントしたディスクが見えないとき
 */
async function probeStorage(
  deps: Deps,
  kind: 'ring' | 'archive',
  path: string,
  progress: (value: SetupTaskProgress) => Promise<void>,
  opts: { mountExpected: boolean } = { mountExpected: false },
): Promise<SetupTaskResult> {
  const root = kind === 'ring' ? deps.ringRoot : deps.archiveRoot;
  if (!isInsideRoot(root, path, { allowRoot: true })) {
    throw new Error(`置き場所は ${root} の下でなければならない`);
  }
  // ディスクが外れているあいだは、ルートのディスクの上に置き場所を作らない
  if (deps.storageGuard !== undefined && !(await deps.storageGuard.check(kind))) {
    throw new Error(
      `録画用のディスクが見つからない（${STORAGE_MARKER_LABELS[kind]}）。ディスクの接続とマウントを確認する`,
    );
  }
  await progress({ phase: 'measuring' });
  if (opts.mountExpected) await assertSeparateMount(path);
  let created = true;
  let reason: 'permission' | 'read_only' | null = null;
  try {
    await mkdir(path, { recursive: true });
  } catch (error) {
    reason = notWritableReasonOf(error);
    if (reason === null) {
      throw new Error(
        `置き場所を作れなかった（${error instanceof Error ? error.message : String(error)}）`,
      );
    }
    created = false;
  }
  let writable = created;
  if (created) {
    const probe = join(path, `.mirune-probe-${process.pid}`);
    try {
      await writeFile(probe, '');
      await rm(probe, { force: true });
    } catch (error) {
      writable = false;
      reason = notWritableReasonOf(error);
    }
    // 保存先のマウントの基準を記録する（のちにマウントが外れたとき、healthが気づけるように。storage-mounts.ts）
    await recordStorageBaseline(deps, [path, root]);
  }
  const fs = await statfs(created ? path : await nearestExisting(path));
  const totalBytes = fs.blocks * fs.bsize;
  const freeBytes = fs.bavail * fs.bsize;
  return {
    kind: 'probe-storage',
    totalBytes,
    freeBytes,
    usedBytes: Math.max(0, totalBytes - fs.bfree * fs.bsize),
    writable,
    ...(writable || reason === null ? {} : { notWritableReason: reason }),
  };
}
