/**
 * 設定画面「マシンと保存先」の「局を取り込む」。
 *
 * - `read-channels`：登録したマシンが受けられる局を読み、放送の種類ごとの数と、まだ取り込んでいない数を数える（何も書かない）
 * - `import-channels`：選んだ放送の種類の局を`channels`に取り込む。全録はオフで入るので、全録（mirakc A）の設定は変わらない。
 *   すでにある局は変えない（名前、物理チャンネル、並び順、全録の設定）。新しい局の並びは既存の後ろに付ける。
 *   予約・視聴（mirakc B）の設定は、受けられる放送の局を全部載せる作りなので、局が増えると変わる。変わるときのみリビジョン
 *   （`config_revisions`）を作り、メンテナンス時刻に反映する（Bの再起動は予約録画を途切れさせうるため、「今すぐ」にはしない）
 *
 * 呼び出す側は、setupキューのジョブ（`setup.ts`）。BS・CSの局が増えたら、有料の局を見られるかの確かめ
 * （`channel-access`キュー）を積む。
 *
 * @see docs/design/settings.md §11
 * @module
 */
import { eq } from 'drizzle-orm';
import {
  countImportable,
  createRevision,
  importServices,
  loadMirakcSnapshot,
  readSetting,
  tunerHosts,
} from '@mirune/shared/db';
import type {
  ChannelType,
  ChannelTypeCounts,
  ScanSummary,
  SetupTaskProgress,
  SetupTaskResult,
} from '@mirune/shared/domain';
import {
  type MirakcClient,
  type MirakcService,
  createMirakcClient,
  buildMirakcConfig,
  managedTargets,
  nextMaintenanceAt,
} from '@mirune/shared/mirakc';
import { jobIds } from '@mirune/shared/queue';
import { enqueueChannelAccess } from './channel-access';
import type { Deps } from './deps';
import { SetupFailure, assertCanScan, readLastScan, runLocalScan } from './isdb-scan';

/** 局の取り込みを頼んだ側の情報 */
export interface ImportContext {
  /** 作業を頼んだ利用者のID（リビジョンの作成者）。分からなければ`null` */
  createdBy: number | null;
}

type Counts = ChannelTypeCounts;
const zero = (): Counts => ({ GR: 0, BS: 0, CS: 0 });

/** このマシンの局を読む作業の進み具合の書き込みと、待ち方（検出の結果を読む間隔、上限） */
export interface LocalReadOptions {
  /** 進み具合を書き込む関数 */
  progress?: (value: SetupTaskProgress) => Promise<void>;
  /** 検出の結果を読む間隔（ミリ秒） */
  pollMs?: number;
  /** 検出を待つ上限（ミリ秒） */
  scanTimeoutMs?: number;
  /** 検出の結果の受け取りを待つ上限（ミリ秒） */
  pickupTimeoutMs?: number;
}

/** マシンが受けられる局の一覧と、その元 */
export interface HostServices {
  /** 局の一覧 */
  services: MirakcService[];
  /** 数えた元。scan：ISDBScannerの結果（いま調べたか、前の結果）、list：録画の仕組み（mirakc）の局の一覧 */
  source: 'scan' | 'list';
  /** このマシンの前の検出の結果の要約（ネットワーク越しはnull） */
  lastScan: ScanSummary | null;
}

/**
 * マシンが受けられる局の一覧を、元の種類つきで読む。ネットワーク越しのマシンは、URLの`/api/services`（相手の一覧）を読む。
 * このマシンは、`source`が`last`なら前の検出の結果（Channels.json）を読む。`auto`なら、全録している局がなく録画中でもなければ
 * ISDBScannerで調べ、そうでなければ録画サーバーのmirakc（Aと、あればB）の一覧（全録の設定にある物理チャンネルの局のみ）を読む。
 *
 * @param deps - coordinatorの依存
 * @param hostId - マシンのID
 * @param source - このマシンの局の読み方。`last`は前の検出の結果、`auto`は状況に応じて検出か一覧
 * @param options - このマシンの局を読む作業の進み具合の書き込みと、待ち方
 * @returns 局の一覧と、数えた元
 * @throws マシンが登録されていないとき。`last`で前の検出の結果がないとき（{@link SetupFailure}）。一覧を読めなかったとき
 */
export async function readHostServicesWithSource(
  deps: Deps,
  hostId: number,
  source: 'auto' | 'last',
  options: LocalReadOptions = {},
): Promise<HostServices> {
  const [host] = await deps.db.select().from(tunerHosts).where(eq(tunerHosts.id, hostId));
  if (host === undefined) throw new Error('マシンが登録されていない');
  if (host.kind !== 'local') {
    return { services: await readHostServices(deps, hostId), source: 'list', lastScan: null };
  }
  if (source === 'last') {
    const last = await readLastScan(deps);
    if (last === null) throw new SetupFailure('no_previous_result', '前の検出の結果がない');
    return { services: last.services, source: 'scan', lastScan: last.summary };
  }
  const canScan = await assertCanScan(deps).then(
    () => true,
    (error: unknown) => {
      if (error instanceof SetupFailure) return false;
      throw error;
    },
  );
  if (canScan) {
    const scanned = await runLocalScan(
      deps,
      options.progress ?? (() => Promise.resolve()),
      options,
    );
    return { services: scanned.services, source: 'scan', lastScan: scanned.summary };
  }
  return {
    services: await readHostServices(deps, hostId),
    source: 'list',
    lastScan: (await readLastScan(deps))?.summary ?? null,
  };
}

/**
 * マシンが受けられる局の一覧を読む。検出はしない。ネットワーク越しのマシンはURLの`/api/services`、このマシンは録画サーバーのmirakcから読む。
 *
 * @param deps - coordinatorの依存
 * @param hostId - マシンのID
 * @returns 局の一覧
 * @throws マシンが登録されていないとき、一覧を読めなかったとき（{@link SetupFailure}）
 */
export async function readHostServices(deps: Deps, hostId: number): Promise<MirakcService[]> {
  const [host] = await deps.db.select().from(tunerHosts).where(eq(tunerHosts.id, hostId));
  if (host === undefined) throw new Error('マシンが登録されていない');
  try {
    if (host.kind === 'local') {
      const clients: MirakcClient[] = [
        deps.client,
        ...(deps.clientB === undefined ? [] : [deps.clientB]),
      ];
      const lists = await Promise.all(
        clients.map((client, i) =>
          // Bは止まっていてもよい（Aの一覧で足りる）
          i === 0 ? client.getServices() : client.getServices().catch(() => []),
        ),
      );
      const byId = new Map<number, MirakcService>();
      for (const list of lists) for (const s of list) if (!byId.has(s.id)) byId.set(s.id, s);
      return [...byId.values()];
    }
    if (host.baseUrl === null) throw new Error('接続先のURLがない');
    return await createMirakcClient({ baseUrl: host.baseUrl, timeoutMs: 15_000 }).getServices();
  } catch (error) {
    throw new SetupFailure(
      'remote_read',
      `局の一覧を読めなかった（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
}

/**
 * 取り込める局の数を数える（`read-channels`）。何も書かない。
 *
 * @param deps - coordinatorの依存
 * @param hostId - マシンのID
 * @param source - このマシンの局の読み方
 * @param options - このマシンの局を読む作業の進み具合の書き込みと、待ち方
 * @returns 放送の種類ごとの数と、まだ取り込んでいない数
 */
export async function readChannels(
  deps: Deps,
  hostId: number,
  source: 'auto' | 'last' = 'auto',
  options: LocalReadOptions = {},
): Promise<SetupTaskResult> {
  const read = await readHostServicesWithSource(deps, hostId, source, options);
  const { total, added } = await countImportable(deps.db, read.services);
  return { kind: 'read-channels', total, added, source: read.source, lastScan: read.lastScan };
}

/**
 * 選んだ放送の種類の局を取り込む（`import-channels`）。予約・視聴の設定が変わるときは、リビジョンを作ってメンテナンス時刻に反映する。
 *
 * @param deps - coordinatorの依存
 * @param hostId - マシンのID
 * @param types - 取り込む放送の種類
 * @param context - 取り込みを頼んだ側の情報
 * @param source - このマシンの局の読み方
 * @param options - このマシンの局を読む作業の進み具合の書き込みと、待ち方
 * @returns 取り込んだ数と、予約・視聴の設定の反映の状態
 */
export async function importChannels(
  deps: Deps,
  hostId: number,
  types: readonly ChannelType[],
  context: ImportContext,
  source: 'auto' | 'last' = 'auto',
  options: LocalReadOptions = {},
): Promise<SetupTaskResult> {
  const { services } = await readHostServicesWithSource(deps, hostId, source, options);
  const { db, now } = deps;

  const [pattern, manageMirakcB, maintenanceTime, wizard] = await Promise.all([
    readSetting(db, 'deployment.pattern'),
    readSetting(db, 'deployment.manage_mirakc_b'),
    readSetting(db, 'maintenance.time'),
    readSetting(db, 'setup.wizard'),
  ]);
  // 初期設定の途中はリビジョンを作らない（「全録を始める」の反映が、Bを含めて作る）
  const setupDone = wizard.status === 'completed';
  const snapshotOptions = { remoteTunerPriority: 0, upstreamDecoded: false };

  const out = await db.transaction(async (tx) => {
    const before = await loadMirakcSnapshot(tx, snapshotOptions);
    const imported = await importServices(tx, services, null, { existing: 'keep', types });
    const added = zero();
    const existing = zero();
    for (const c of imported) (c.isNew ? added : existing)[c.type] += 1;
    if (!setupDone || imported.every((c) => !c.isNew)) {
      return {
        added,
        existing,
        revision: null as null | { id: number; scheduledAt: Date; superseded: number[] },
      };
    }
    const after = await loadMirakcSnapshot(tx, snapshotOptions);
    // Bの設定は、受けられる放送の局を全部載せる作り。局が増えてBの設定が変わるときのみ、リビジョンを作る。
    // A（全録）の設定は、全録の局のみを載せるので、取り込みでは変わらない。Aの設定に前から作れない問題があっても、Bは反映できる
    if (!managedTargets({ pattern, manageMirakcB }).includes('mirakc_b')) {
      return { added, existing, revision: null };
    }
    const yamlOf = (snapshot: typeof after): string | null => {
      try {
        return buildMirakcConfig('mirakc_b', snapshot);
      } catch {
        return null;
      }
    };
    const planned = yamlOf(after);
    if (planned === null || planned === yamlOf(before)) return { added, existing, revision: null };
    const scheduledAt = nextMaintenanceAt(maintenanceTime, now());
    const created = await createRevision(tx, {
      target: 'mirakc_b',
      yaml: planned,
      ringPlan: null,
      createdBy: context.createdBy,
      applyMode: 'maintenance',
      scheduledAt,
      warnings: [],
    });
    return {
      added,
      existing,
      revision: { id: created.id, scheduledAt, superseded: created.supersededIds },
    };
  });

  // BS・CSの局が増えたら、有料の局を見られるかを確かめる（docs/design/paid-channels-remote-card.md §2.3）
  if (out.added.BS + out.added.CS > 0) await enqueueChannelAccess(deps, 'import');

  if (out.revision === null) {
    return {
      kind: 'import-channels',
      added: out.added,
      existing: out.existing,
      reserve: { status: 'unchanged', scheduledAt: null },
    };
  }
  const revision = out.revision;
  for (const id of revision.superseded) {
    await deps.queues.mirakcConfig.remove(jobIds.mirakcConfig(id)).catch(() => undefined);
  }
  let queued = true;
  try {
    await deps.queues.mirakcConfig.add(
      'mirakc-config',
      { revisionId: revision.id },
      {
        jobId: jobIds.mirakcConfig(revision.id),
        delay: Math.max(0, revision.scheduledAt.getTime() - now().getTime()),
      },
    );
  } catch (error) {
    queued = false;
    deps.log.error({ err: error, revisionId: revision.id }, '予約・視聴の設定の反映を積めなかった');
  }
  return {
    kind: 'import-channels',
    added: out.added,
    existing: out.existing,
    reserve: {
      status: queued ? 'scheduled' : 'not_queued',
      scheduledAt: revision.scheduledAt.toISOString(),
    },
  };
}
