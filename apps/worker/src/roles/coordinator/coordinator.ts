/**
 * coordinator本体。録画サーバーに1つだけ動かし、Redisのロックで1つに絞る。取れない間は待機して、持っている側が
 * 止まったら引き継ぐ。
 *
 * 動いている間は、次のキューのワーカーを持ち、定期のジョブを張り、mirakc A・Bのイベント（SSE）を購読する。
 *
 * - `reconcile`（録画の突き合わせ）、`epg`（番組情報の取り込み）、`registry`（encoderなどの結果の登録）、
 *   `retention`（自動削除・維持の時刻の処理）、`health`（全録の確認）、`mirakc-config`（設定の反映）、`setup`（初期設定の作業）、
 *   `logos`（局ロゴの収集）、`channel-access`（有料の局の確かめ）、`backup`（設定とDBのバックアップ）、
 *   `reservation`（予約録画の突き合わせ）、`notify`（通知の送信）、`release`（新しいバージョンの確認）
 * - ペイロードは`@mirune/shared/queue`の各`*PayloadSchema`。受け取ったら必ずparseする
 * - イベントは突き合わせを早めるシグナルにすぎない。取りこぼしは、定期の突き合わせの保険が拾う
 *
 * @see docs/design/skeleton.md §4.1
 * @see docs/design/skeleton.md §4.5
 * @module
 */
import { Worker } from 'bullmq';
import type { Logger } from 'pino';
import { createExportTargets } from '../../adapters/export-target';
import type { PgTools } from '../../adapters/pg-backup';
import type { StorageMarkerGuard } from '../../adapters/storage-marker';
import {
  type Database,
  createDb,
  listViewers,
  readSetting,
  refreshRecommendationsIfStale,
} from '@mirune/shared/db';
import { createMirakcAClient, createMirakcClient } from '@mirune/shared/mirakc';
import {
  BULL_PREFIX,
  backupPayloadSchema,
  channelAccessPayloadSchema,
  createQueues,
  createRedisConnection,
  epgPayloadSchema,
  jobIds,
  logosPayloadSchema,
  mirakcConfigPayloadSchema,
  queueNames,
  releasePayloadSchema,
  reconcilePayloadSchema,
  registryPayloadSchema,
  reservationPayloadSchema,
  retentionPayloadSchema,
  setupPayloadSchema,
} from '@mirune/shared/queue';
import { runBackup, scheduleCatchUp } from './backup';
import { type ReleaseCheck, createReleaseSchedule, runReleaseCheck } from './release-check';
import { requeueLostRevisions } from './revision-requeue';
import { settleTunerRoles } from './tuner-roles-settle';
import { handleCmLogoRegistry, isCmRegistryPayload, publishActiveCmLogos } from './cm-logos';
import { isCaptionRegistryPayload, registerCaptions } from './caption-extract';
import {
  isTranscriptRegistryPayload,
  registerTranscript,
  registerTranscriptProgress,
} from './transcribe';
import { isTelopRegistryPayload, registerTelop, registerTelopProgress } from './telop';
import { handleCmDetectRegistry, isCmDetectRegistryPayload, onCmSourceKept } from './cm-detect';
import { handleCmLogoCleanup, isCmLogoCleanupPayload } from './cm-logo-cleanup';
import type { Deps } from './deps';
import {
  enqueueBroadcastThumbnails,
  enqueueThumbnailRedoQuietly,
  handleThumbnailRegistry,
  isThumbnailRegistryPayload,
} from './thumbnail-redo';
import { importEpg } from './epg-import';
import { ensureSeriesRules } from './series-regroup';
import { checkEncoderAvailability } from './encoder-alerts';
import { importGpuAlerts } from './gpu-alerts';
import { runHealth } from './health';
import { abortableSleep, eventActions, runEventLoop, runEventLoops } from './events';
import { startJobsMirror } from './jobs-mirror';
import { registerKeepCopy, startKeepCopyMirror, syncKeepCopies } from './keep-copy';
import { createExportSync, registerExport, startExportMirror } from './export';
import { runLogosJob } from './logos';
import { runChannelAccessJob, weeklyAccessCron } from './channel-access';
import { tryAcquireLock } from './lock';
import { applyRevision } from './mirakc-config';
import { requeueUnsentNotifications, startNotifyWorker } from './notify';
import { reconcileAll, reconcileRecorder } from './reconcile';
import { recordEvent } from './recording-events';
import { expandReservationRules } from './reservations/rules';
import { sweepReserveFiles } from './reservations/sweep';
import { stopSelfRecording } from './reservations/self-record';
import { syncReservations } from './reservations/sync';
import { deleteReservedProgram } from './delete-reserved';
import { runSignalDigest } from './signal-digest';
import { registerConverted } from './registry';
import {
  type RetentionOptions,
  maintenanceCron,
  refreshStorageUsage,
  runPurgeDetached,
  runRetention,
} from './retention';
import { runSetupTask } from './setup';
import { recordRecorderStop } from './tuner-faults';
import { type WorkerIdentity, heartbeat, registerWorker } from './workers';

/** coordinatorの時間の設定（ミリ秒）。テストで速めるために差し替えられる */
export interface Timings {
  /** 取りこぼしの保険の突き合わせ。未指定ならsettingsのreconcile.interval_minutes */
  reconcileIntervalMs?: number;
  /** 未指定ならsettingsのepg.import_interval_minutes */
  epgIntervalMs?: number;
  /** 空き容量の確認の間隔。未指定ならsettingsのreconcile.interval_minutes */
  retentionIntervalMs?: number;
  /** 全録が止まっていないかの確認の間隔（healthキュー） */
  healthIntervalMs: number;
  /** 局ロゴを集める時期の電波があるかの確認の間隔。集めるのは1回に1電波、最長12分 */
  logosIntervalMs: number;
  /** 期限切れを消す時刻（日本時間のHH:MM）。未指定ならsettingsのmaintenance.time */
  maintenanceTime?: string;
  /** バックアップを取る時刻（日本時間のHH:MM）。未指定ならsettingsのbackup.time */
  backupTime?: string;
  /** `record-started`などのイベントから突き合わせまでの待ち（続けて来るイベントをまとめる） */
  reconcileDebounceMs: number;
  /** 番組情報の更新のイベントから取り込みまでの待ち（続けて来るイベントをまとめる） */
  epgDebounceMs: number;
  /** `/events`の再接続の待ちの最小 */
  sseBackoffMinMs: number;
  /** `/events`の再接続の待ちの上限 */
  sseBackoffMaxMs: number;
  /** `/events`に何も届かないまま、この時間が過ぎたらつなぎ直す */
  sseIdleTimeoutMs: number;
  /** 全録のチューナー別のmirakcの一覧（`/events`のつなぐ先）を見直す間隔 */
  shardRefreshMs: number;
  /** coordinatorのロックの有効期間。この3分の1ごとに延長する */
  lockTtlMs: number;
}

/** {@link Timings}の既定値のうち、設定から読まないもの */
export const defaultTimings: Timings = {
  healthIntervalMs: 60_000,
  logosIntervalMs: 5 * 60_000,
  reconcileDebounceMs: 2_000,
  epgDebounceMs: 30_000,
  sseBackoffMinMs: 1_000,
  sseBackoffMaxMs: 30_000,
  sseIdleTimeoutMs: 10 * 60_000,
  shardRefreshMs: 10_000,
  lockTtlMs: 30_000,
};

/** {@link createCoordinator}の設定 */
export interface CoordinatorOptions {
  /** Postgresの接続URL */
  databaseUrl: string;
  /** Redisの接続URL */
  redisUrl: string;
  /** 全録用のmirakc AのURL */
  mirakcABaseUrl: string;
  /** 予約・視聴用のmirakc B（任意）。全録していない局の番組情報を読む */
  mirakcBBaseUrl?: string;
  /** このworkerの名前（coordinatorのロックの持ち主を表す） */
  workerName: string;
  /** ロガー */
  log: Logger;
  /** 変換済みの保存先のルート。自動削除はこの下のファイルしか消さない。未指定は`/srv/mirune/archive` */
  archiveRoot?: string;
  /** 全録のリングのルート。全録から外した局の放送画質を読み、期間が過ぎたら削除する。未指定は`/srv/mirune/ring` */
  ringRoot?: string;
  /**
   * 保存先のマーカーの確認（録画用のディスクが外れているあいだ、ルートのディスクへ書かない。`docs/design/installer.md` §17.3）。
   * 未指定なら確認しない（マーカーの仕組みを入れていない環境、テスト）
   */
  storageGuard?: StorageMarkerGuard;
  /** 時間の設定の差し替え（テスト用） */
  timings?: Partial<Timings>;
  /** 現在時刻を返す関数（テストで差し替える） */
  now?: () => Date;
  /** mirakc Aの状態ディレクトリ。healthが反映中の判定と記録の立て直しの結果に使う。未指定なら見ない */
  mirakcStateDir?: string;
  /** mirakc Bの状態ディレクトリ。設定の反映でBの設定を置く。未指定ならBは反映しない */
  mirakcBStateDir?: string;
  /** 録画の書き出し用の置き場所（MIRUNE_EXPORT_DIR）。未指定なら書き出しを積まない */
  exportDir?: string;
  /** このMiruneのインストールのID（書き出し先の目印と照合する） */
  installId?: string;
  /** 自分のマシンを変換ワーカーとして`workers`テーブルに登録する（役割、ツールの種類、同時実行数の初期値）。未指定なら登録しない */
  workerIdentity?: WorkerIdentity;
  /** mirakc-aribの実行ファイルのパス（局ロゴを集める）。未指定なら局ロゴは集めない */
  mirakcAribPath?: string;
  /** テストで容量の測り方を差し替える */
  retention?: RetentionOptions;
  /**
   * 設定と番組情報（DB）の毎日のバックアップ。`dir`は保存先、`tools`は`pg_dump`・`pg_restore`。
   * 未指定ならバックアップのジョブを登録しない（結合テストなど）
   */
  backup?: { dir: string; tools: PgTools };
  /**
   * 新しいバージョンの確認（`docs/design/release-update.md` §5.3）。未指定（取得元を設定していない）なら定期のジョブを登録しない
   */
  release?: ReleaseCheck;
}

/** {@link createCoordinator}が返す、coordinatorの操作 */
export interface Coordinator {
  /** coordinatorとしての処理が動き始めたら解決する（ロックを取れるまで待つ） */
  whenActive: () => Promise<void>;
  /** coordinatorを止める。ロックを手放し、キューとDBの接続を閉じる */
  stop: () => Promise<void>;
}

/**
 * 設定から、間隔（分）をミリ秒で読む。
 *
 * @param db - DB
 * @param key - 設定のキー
 * @returns 間隔（ミリ秒）
 */
async function readIntervalMs(
  db: Database,
  key: 'reconcile.interval_minutes' | 'epg.import_interval_minutes',
) {
  return (await readSetting(db, key)) * 60_000;
}

/**
 * coordinatorを作る。作ってすぐ、ロックを取れるまで待機を始める。録画サーバーに1つだけ動かす。
 * Redisのロックで1つに絞り、取れない間は待機して、持っている側が止まったら引き継ぐ。
 * ロックを失ったら、動かしているものを止めて待機に戻る。
 *
 * @param options - 接続先、保存先のルート、時間の設定など
 * @returns 動き始めるのを待つ関数と、止める関数
 * @see docs/design/skeleton.md §4.1
 */
export function createCoordinator(options: CoordinatorOptions): Coordinator {
  const timings = { ...defaultTimings, ...options.timings };
  const log = options.log.child({ role: 'coordinator' });
  const stopController = new AbortController();
  let activeResolve: () => void = () => undefined;
  const active = new Promise<void>((resolve) => {
    activeResolve = resolve;
  });

  const { db, close: closeDb } = createDb(options.databaseUrl, {
    applicationName: 'mirune-worker',
  });
  const redis = createRedisConnection(options.redisUrl);

  // activateが途中で投げたときに、そこまでに作ったキューとWorkerを閉じる処理（作るたびに置き換える）。
  // 閉じないと、やり直すたびにWorkerが増え、同じキューを2つ以上が並んで処理する
  const activate = async (setCleanup: (close: () => Promise<void>) => void) => {
    const queues = createQueues(redis);
    setCleanup(() => queues.close());
    // 全録は、チューナー別のmirakcの形ならチューナー別のmirakcごとに読み分ける。チューナー別のmirakcがなければ今のmirakc-aのURL
    // （docs/design/timeshift-hot-change.md §4.8）
    const clientA = createMirakcAClient({
      baseUrl: options.mirakcABaseUrl,
      ...(options.mirakcStateDir === undefined ? {} : { stateDir: options.mirakcStateDir }),
    });
    const deps: Deps = {
      db,
      client: clientA,
      ...(options.mirakcBBaseUrl === undefined
        ? {}
        : // 応えないときに1局ごとに長く待たないよう、短くする（取り込みの前に1回確かめる）
          { clientB: createMirakcClient({ baseUrl: options.mirakcBBaseUrl, timeoutMs: 15_000 }) }),
      mirakcABaseUrl: options.mirakcABaseUrl,
      queues,
      redis,
      log,
      now: options.now ?? (() => new Date()),
      archiveRoot: options.archiveRoot ?? '/srv/mirune/archive',
      ringRoot: options.ringRoot ?? '/srv/mirune/ring',
      ...(options.storageGuard === undefined ? {} : { storageGuard: options.storageGuard }),
      ...(options.mirakcStateDir === undefined ? {} : { mirakcStateDir: options.mirakcStateDir }),
      ...(options.exportDir === undefined
        ? {}
        : { exportTargets: createExportTargets({ exportDir: options.exportDir }) }),
      ...(options.installId === undefined ? {} : { installId: options.installId }),
      ...(options.mirakcBStateDir === undefined
        ? {}
        : { mirakcBStateDir: options.mirakcBStateDir }),
      stopSignal: stopController.signal,
      ...(options.mirakcAribPath === undefined ? {} : { mirakcAribPath: options.mirakcAribPath }),
      ...(options.backup === undefined
        ? {}
        : {
            backup: {
              dir: options.backup.dir,
              databaseUrl: options.databaseUrl,
              tools: options.backup.tools,
            },
          }),
    };
    const reconcileEvery =
      timings.reconcileIntervalMs ?? (await readIntervalMs(db, 'reconcile.interval_minutes'));
    const epgEvery =
      timings.epgIntervalMs ?? (await readIntervalMs(db, 'epg.import_interval_minutes'));
    // 空き容量の確認は、突き合わせと同じ間隔（テストで突き合わせを速めても、こちらは速めない）
    const retentionEvery =
      timings.retentionIntervalMs ?? (await readIntervalMs(db, 'reconcile.interval_minutes'));
    const maintenanceTime = timings.maintenanceTime ?? (await readSetting(db, 'maintenance.time'));
    const backupTime = timings.backupTime ?? (await readSetting(db, 'backup.time'));

    // メンテナンス時刻に動く予定（予約録画の保存先の走査、期限切れの自動削除、空いたチューナーを戻す処理）。
    // 設定の変更が起動し直さなくても効くよう、healthの確認で時刻を読み直し、変わっていれば張り直す
    let scheduledMaintenanceTime = maintenanceTime;
    const scheduleMaintenance = async (time: string): Promise<void> => {
      const repeat = { pattern: maintenanceCron(time), tz: 'Asia/Tokyo' };
      await queues.reservation.upsertJobScheduler('reservation-sweep', repeat, {
        name: 'reservation',
        data: { action: 'sweep' },
      });
      await queues.retention.upsertJobScheduler('retention-maintenance', repeat, {
        name: 'retention',
        data: { mode: 'maintenance' },
      });
      await queues.retention.upsertJobScheduler('tuner-roles-settle', repeat, {
        name: 'retention',
        data: { mode: 'tuner-roles-settle' },
      });
      scheduledMaintenanceTime = time;
    };
    const refreshMaintenance = async (): Promise<void> => {
      if (timings.maintenanceTime !== undefined) return;
      const time = await readSetting(db, 'maintenance.time');
      if (time === scheduledMaintenanceTime) return;
      await scheduleMaintenance(time);
      log.info({ time }, 'メンテナンス時刻の変更を予定に反映した');
    };

    const releaseSchedule = createReleaseSchedule(deps, options.release);
    const exportSync = createExportSync(deps);
    let seriesRulesChecked = false;
    const workerOptions = { connection: redis, prefix: BULL_PREFIX, concurrency: 1 };
    const workers = [
      new Worker(
        queueNames.reconcile,
        async (job) => {
          const { recorder } = reconcilePayloadSchema.parse(job.data);
          if (recorder === null) await reconcileAll(deps);
          else await reconcileRecorder(deps, recorder);
          // 残した番組の放送画質のうち、録画が終わったものをコピーに積む（上書きまでの残り時間で優先度を決める）
          await syncKeepCopies(deps).catch((error: unknown) => {
            log.error({ err: error }, '放送画質のコピーを積めなかった');
          });
          // DR（放送画質）のまま残す設定のとき、コピーが済んだDRのサムネイルを作る（docs/design/dr-store.md §4）
          await enqueueBroadcastThumbnails(deps).catch((error: unknown) => {
            log.error({ err: error }, 'DR（放送画質）のサムネイルを積めなかった');
          });
          // 録画の書き出し（NASなど）。応答しない書き出し先があるので、終わりを待たない
          exportSync.run();
        },
        workerOptions,
      ),
      new Worker(
        queueNames.epg,
        async (job) => {
          const { serviceId } = epgPayloadSchema.parse(job.data);
          // シリーズの決まりのバージョンが変わっていたら、取り込みの前に1回だけまとめ直す（取り込みと同じ処理で、同時に走らない）
          if (!seriesRulesChecked) {
            seriesRulesChecked = true;
            await ensureSeriesRules(deps);
          }
          await importEpg(deps, serviceId);
          // 毎回予約の規則を、新しい番組情報で展開する（全局の取り込みのあと。docs/design/reservation.md §4.1）
          if (serviceId === null) {
            const expanded = await expandReservationRules(deps).catch((error: unknown) => {
              log.error({ err: error }, '毎回予約の規則を展開できなかった');
              return null;
            });
            if (expanded !== null && expanded.created > 0) await signalReservation(0);
          }
        },
        workerOptions,
      ),
      new Worker(
        queueNames.registry,
        async (job) => {
          const payload = registryPayloadSchema.parse(job.data);
          if (payload.kind === 'register-converted') {
            const outcome = await registerConverted(deps, payload);
            // CM解析が先に済んでいた番組は、CMを避けた位置でサムネイルを取り直す（thumbnails.md §3）
            if (outcome === 'registered') {
              await enqueueThumbnailRedoQuietly(deps, {
                mediaId: payload.mediaId,
                requireCm: true,
              });
            }
            // 変換が録画データを残した：その番組のCMの位置を調べる順番を前に出す（cm-detection.md §4.22の8）
            const kept = payload.result.cmSource;
            if (outcome === 'registered' && kept !== undefined) {
              await onCmSourceKept(deps, kept).catch((error: unknown) => {
                log.warn(
                  { err: error, mediaId: payload.mediaId },
                  'CMの位置を調べる順番を前に出せなかった',
                );
              });
            }
          } else if (payload.kind === 'register-keep-copy') await registerKeepCopy(deps, payload);
          else if (payload.kind === 'register-export') await registerExport(deps, payload);
          else if (isCaptionRegistryPayload(payload)) {
            const outcome = await registerCaptions(deps, payload);
            log.debug({ kind: payload.kind, outcome }, '字幕の登録');
          } else if (isTranscriptRegistryPayload(payload)) {
            const outcome =
              payload.kind === 'register-transcript'
                ? await registerTranscript(deps, payload)
                : await registerTranscriptProgress(deps, payload);
            log.debug({ kind: payload.kind, outcome }, '文字起こしの登録');
          } else if (isTelopRegistryPayload(payload)) {
            const outcome =
              payload.kind === 'register-telop'
                ? await registerTelop(deps, payload)
                : await registerTelopProgress(deps, payload);
            log.debug({ kind: payload.kind, outcome }, 'テロップの読み取りの登録');
          } else if (isThumbnailRegistryPayload(payload)) {
            const outcome = await handleThumbnailRegistry(deps, payload);
            log.debug({ kind: payload.kind, outcome }, 'サムネイルの取り直し');
          } else if (isCmDetectRegistryPayload(payload)) {
            const outcome = await handleCmDetectRegistry(deps, payload);
            log.debug({ kind: payload.kind, outcome }, 'CMの位置の登録');
          } else if (isCmLogoCleanupPayload(payload)) {
            const outcome = await handleCmLogoCleanup(deps);
            log.info({ kind: payload.kind, outcome }, 'ロゴの画像の片づけ');
          } else if (isCmRegistryPayload(payload)) {
            const outcome = await handleCmLogoRegistry(deps, payload);
            log.info({ kind: payload.kind, logoId: payload.logoId, outcome }, 'ロゴ作りの登録');
          }
        },
        workerOptions,
      ),
      new Worker(
        queueNames.retention,
        async (job) => {
          const payload = retentionPayloadSchema.parse(job.data);
          if (payload.mode === 'purge-detached') await runPurgeDetached(deps, payload.serviceId);
          else if (payload.mode === 'delete-reserved') {
            await deleteReservedProgram(deps, payload.programId);
          } else if (payload.mode === 'tuner-roles-settle') {
            await settleTunerRoles(deps);
          } else await runRetention(deps, payload.mode, options.retention);
        },
        workerOptions,
      ),
      new Worker(
        queueNames.health,
        async () => {
          if (options.workerIdentity !== undefined) {
            await heartbeat(deps, options.workerIdentity.name).catch(() => undefined);
          }
          await runHealth(deps);
          // メンテナンス時刻の変更と、積み損ねた設定の反映。失敗してもhealthの結果には影響させない
          await refreshMaintenance().catch((error: unknown) => {
            log.warn({ err: error }, 'メンテナンス時刻の変更を予定に反映できなかった');
          });
          await releaseSchedule.refresh().catch((error: unknown) => {
            log.warn({ err: error }, '新しいバージョンの確認の間隔の変更を反映できなかった');
          });
          await requeueLostRevisions(deps).catch((error: unknown) => {
            log.warn({ err: error }, '積み損ねた設定の反映を確かめられなかった');
          });
          // 保存先の容量の測り直し（自動削除の確認とは別に、healthの間隔で）。失敗してもhealthの結果には影響させない
          await refreshStorageUsage(deps, options.retention).catch((error: unknown) => {
            log.warn({ err: error }, '保存先の容量を測り直せなかった');
          });
          // GPUを使えない状態が続いているworkerの通知（workerのguardがRedisに積んだ出来事から）。失敗してもhealthの結果には影響させない
          await importGpuAlerts(deps).catch((error: unknown) => {
            log.warn({ err: error }, 'GPUを使えない通知を取り込めなかった');
          });
          // 使えるエンコーダーがなく、変換を始められないマシンの通知。失敗してもhealthの結果には影響させない
          await checkEncoderAvailability(deps).catch((error: unknown) => {
            log.warn({ err: error }, 'エンコーダーを使えない通知を確認できなかった');
          });
          // ドロップとエラーの通知（局ごとに1日1回、翌朝にまとめて出す）。失敗してもhealthの結果には影響させない
          await runSignalDigest(deps).catch((error: unknown) => {
            log.warn({ err: error }, 'ドロップとエラーの通知を組み立てられなかった');
          });
          // おすすめの計算（30分ごと、視聴の記録が変わったあとは5分まで早める。結果はテーブルに置き、webは読むだけ）。
          // ユーザーごとに1人ずつ回す（8人まで。docs/design/users.md §10）。1人の失敗でほかの人を止めず、healthの結果にも影響させない
          await listViewers(db)
            .then(async (viewers) => {
              for (const viewer of viewers) {
                await refreshRecommendationsIfStale(db, viewer.id, deps.now()).catch(
                  (error: unknown) => {
                    log.warn({ err: error, userId: viewer.id }, 'おすすめを計算できなかった');
                  },
                );
              }
            })
            .catch((error: unknown) => {
              log.warn({ err: error }, 'おすすめを計算できなかった');
            });
        },
        workerOptions,
      ),
      // 設定の反映（docs/design/skeleton.md §6.4）。待ちが数分かかるので、ほかのキューとは別に待つ
      new Worker(
        queueNames.mirakcConfig,
        async (job) => {
          const { revisionId, deferredSince } = mirakcConfigPayloadSchema.parse(job.data);
          await applyRevision(
            deps,
            revisionId,
            deferredSince === undefined ? {} : { deferredSince },
          );
        },
        workerOptions,
      ),
      // 初期設定の作業（チャンネルの検出は数分〜数十分かかるので、ほかのキューとは別に待つ）
      new Worker(
        queueNames.setup,
        async (job) => {
          const { taskId } = setupPayloadSchema.parse(job.data);
          await runSetupTask(deps, taskId);
        },
        workerOptions,
      ),
      // 局ロゴの収集（1回に1電波。最長12分かかるので、ほかのキューとは別に待つ）
      new Worker(
        queueNames.logos,
        async (job) => {
          await runLogosJob(deps, logosPayloadSchema.parse(job.data));
        },
        workerOptions,
      ),
      // 有料の局を見られるかの確かめ（中継器ごとに十数秒。数分かかるので、ほかのキューとは別に待つ）
      new Worker(
        queueNames.channelAccess,
        async (job) => {
          await runChannelAccessJob(deps, channelAccessPayloadSchema.parse(job.data));
        },
        workerOptions,
      ),
      // 設定と番組情報（DB）のバックアップ。1本が数十秒〜数分かかるので、ほかのキューとは別に待つ
      new Worker(
        queueNames.backup,
        async (job) => {
          backupPayloadSchema.parse(job.data);
          // 追いつきの1本は、設定で無効にされていれば取らない（定期と同じ）。どちらも失敗は通知し、例外にはしない
          await runBackup(deps, job.id === jobIds.backupCatchUp ? 'catch-up' : 'scheduled');
        },
        workerOptions,
      ),
      // 新しいバージョンの確認（取得元が遅くても、ほかのキューを待たせない）
      new Worker(
        queueNames.release,
        async (job) => {
          releasePayloadSchema.parse(job.data);
          if (options.release !== undefined) await runReleaseCheck(deps, options.release.source);
        },
        workerOptions,
      ),
      // 通常の予約録画の突き合わせ（docs/design/reservation.md §2）。シグナル・Bのイベント・定期のどれでも同じ処理
      new Worker(
        queueNames.reservation,
        async (job) => {
          const { action } = reservationPayloadSchema.parse(job.data);
          // 規則の展開と保存先の走査は、作った予約・取り込んだ結果をすぐ同期に乗せる
          if (action === 'expand-rules') await expandReservationRules(deps);
          else if (action === 'sweep') await sweepReserveFiles(deps);
          await syncReservations(deps);
        },
        workerOptions,
      ),
      // 通知の送信。失敗しても再試行するだけで、ほかの処理を止めない
      startNotifyWorker(deps),
    ];
    setCleanup(async () => {
      await Promise.all(workers.map((worker) => worker.close()));
      await queues.close();
    });
    for (const worker of workers) {
      worker.on('error', (error) => {
        log.error({ err: error, queue: worker.name }, 'キューの処理でエラー');
      });
      worker.on('failed', (job, error) => {
        log.warn({ err: error, queue: worker.name, jobId: job?.id }, 'ジョブが失敗した');
      });
    }

    // 取りこぼしの保険：SSEが切れていても止まらない
    await queues.reconcile.upsertJobScheduler(
      'reconcile-all',
      { every: reconcileEvery },
      { name: 'reconcile', data: { recorder: null } },
    );
    await queues.epg.upsertJobScheduler(
      'epg-all',
      { every: epgEvery },
      { name: 'epg', data: { serviceId: null } },
    );

    // 予約の突き合わせの保険（Bのイベントが切れていても、5分ごとに登録・結果の取り込みを進める）
    await queues.reservation.upsertJobScheduler(
      'reservation-sync',
      { every: reconcileEvery },
      { name: 'reservation', data: { action: 'sync' } },
    );
    // 自動削除：空き容量は定期的に、期限切れは維持の時刻に1回
    await queues.retention.upsertJobScheduler(
      'retention-capacity',
      { every: retentionEvery },
      { name: 'retention', data: { mode: 'capacity' } },
    );

    // 期限切れの自動削除、予約で録ったDRの保存先の走査（取り込み漏れの保険）、空いたチューナーを予約・視聴用へ戻す処理
    // （用途が自動のときのみ。中で確かめる）：メンテナンス時刻に1回
    await scheduleMaintenance(maintenanceTime);

    // 設定と番組情報（DB）のバックアップ：毎日、自動削除の少し前に1本。無効にされたら予定を外す
    if (options.backup !== undefined) {
      if (await readSetting(db, 'backup.enabled')) {
        await queues.backup.upsertJobScheduler(
          'backup-daily',
          { pattern: maintenanceCron(backupTime), tz: 'Asia/Tokyo' },
          { name: 'backup', data: {} },
        );
        await scheduleCatchUp(deps);
      } else {
        await queues.backup.removeJobScheduler('backup-daily').catch(() => undefined);
      }
    }

    // 新しいバージョンの確認：取得元を設定しているときのみ（既定は1日に1回）
    await releaseSchedule.start();

    // 有料の局を見られるかの確かめ：毎週月曜、メンテナンス時刻の30分後（docs/design/paid-channels-remote-card.md §2.3）
    await queues.channelAccess.upsertJobScheduler(
      'channel-access-weekly',
      { pattern: weeklyAccessCron(maintenanceTime), tz: 'Asia/Tokyo' },
      { name: 'channel-access', data: { reason: 'weekly' } },
    );

    // 全録が止まっていないかの確認と、記録の立て直しの通知
    await queues.health.upsertJobScheduler(
      'health-all',
      { every: timings.healthIntervalMs },
      { name: 'health', data: {} },
    );

    // 局ロゴ：集めに行く時期の電波があれば1つ集める（足りないうちは順に、そろったら月1回ほどの見直し）
    if (options.mirakcAribPath !== undefined) {
      await queues.logos.upsertJobScheduler(
        'logos-all',
        { every: timings.logosIntervalMs },
        { name: 'logos', data: { transportGroup: null } },
      );
    }

    // 自分のマシンを変換ワーカーとして登録し、設定をencoderに渡す
    if (options.workerIdentity !== undefined) {
      await registerWorker(deps, options.workerIdentity).catch((error: unknown) => {
        log.error({ err: error }, '変換ワーカーを登録できなかった');
      });
    }

    // CMスキップの使用中のロゴのデータを、encoderが読むRedisに置き直す（Redisが入れ替わっても読めるように）
    await publishActiveCmLogos(deps).catch((error: unknown) => {
      log.warn({ err: error }, 'ロゴのデータをRedisに置き直せなかった');
    });

    // 送っていない最近の通知を積み直す（データベースの復元でnotifyキューを消したあとも送るため。
    // docs/design/release-update.md §8.2）。送った印で照合するので、二重には送らない
    await requeueUnsentNotifications(deps).catch((error: unknown) => {
      log.warn({ err: error }, '送っていない通知を積み直せなかった');
    });

    const mirror = startJobsMirror(deps, redis);
    const keepCopyMirror = startKeepCopyMirror(deps, redis);
    const exportMirror = startExportMirror(deps, redis);

    const signal = async (run: () => Promise<unknown>, what: string) => {
      try {
        await run();
      } catch (error) {
        log.warn({ err: error }, `合図を積めなかった：${what}`);
      }
    };
    const signalReconcile = (recorder: string | null, delay: number) =>
      signal(
        () =>
          queues.reconcile.add(
            'reconcile',
            { recorder },
            { jobId: jobIds.reconcile(recorder), delay },
          ),
        'reconcile',
      );
    const signalEpg = (serviceId: number | null, delay: number) =>
      signal(
        () => queues.epg.add('epg', { serviceId }, { jobId: jobIds.epg(serviceId), delay }),
        'epg',
      );
    const signalReservation = (delay: number) =>
      signal(
        () =>
          queues.reservation.add(
            'reservation',
            { action: 'sync' },
            { jobId: jobIds.reservationSync, delay },
          ),
        'reservation',
      );

    // 全録に関わる出来事の記録（録りこぼしの原因の突き合わせ。docs/design/recording-report.md）
    // 全録のチューナー別のmirakcごとに /events につなぐ。すべてのチューナー別のmirakcにつながっている間をeventsConnectedとし、1つでも切れたら
    // events_disconnected、すべてつながり直したらevents_connectedを残す（録りこぼしの報告がセグメントとして読む）
    let eventsConnected = false;
    const connectedEndpoints = new Set<string>();
    const eventKinds = {
      'timeshift.started': 'recorder_started',
      'timeshift.stopped': 'recorder_stopped',
      'timeshift.record-started': 'record_started',
    } as const;
    const eventLoop = new AbortController();
    const eventLoopDone = runEventLoops({
      endpoints: clientA.endpoints,
      refreshMs: timings.shardRefreshMs,
      signal: eventLoop.signal,
      log,
      backoffMinMs: timings.sseBackoffMinMs,
      backoffMaxMs: timings.sseBackoffMaxMs,
      idleTimeoutMs: timings.sseIdleTimeoutMs,
      // つなぎ直したときは、切れていた間の分を拾う
      onOpen: (endpoint) => {
        connectedEndpoints.add(endpoint);
        void signalReconcile(null, 0);
        void signalEpg(null, timings.epgDebounceMs);
        void clientA.endpoints().then(
          (endpoints) => {
            if (eventsConnected || !endpoints.every((e) => connectedEndpoints.has(e))) return;
            eventsConnected = true;
            void recordEvent(deps, { kind: 'events_connected' });
          },
          () => undefined,
        );
      },
      onClose: (endpoint, reason) => {
        connectedEndpoints.delete(endpoint);
        if (!eventsConnected) return;
        eventsConnected = false;
        void recordEvent(deps, {
          kind: 'events_disconnected',
          payload: { reason, ...(endpoint === options.mirakcABaseUrl ? {} : { endpoint }) },
        });
      },
      onEvent: (event) => {
        if (
          event.name === 'timeshift.record-started' ||
          event.name === 'timeshift.started' ||
          event.name === 'timeshift.stopped'
        ) {
          // 番組の切れ目や録画の開始・停止は、あとで追えるようinfoで残し、出来事の記録にも書く
          log.info({ event: event.name, ...event.data }, 'mirakcのイベントを受けた');
          void recordEvent(deps, {
            kind: eventKinds[event.name],
            recorder: event.data.recorder,
          });
        }
        for (const action of eventActions(event)) {
          if (action.kind === 'reconcile')
            void signalReconcile(action.recorder, timings.reconcileDebounceMs);
          else if (action.kind === 'epg') void signalEpg(action.serviceId, timings.epgDebounceMs);
          else if (action.kind === 'recorder-stopped') {
            recordRecorderStop(deps, action.recorder).catch((error: unknown) => {
              log.error({ err: error }, 'チューナーの異常を記録できなかった');
            });
          }
          // Aは予約録画をしないので、recording.* は来ない（来ても何もしない）
        }
      },
    });

    // 予約・視聴用のmirakc Bの /events（予約録画の開始・終了・失敗・時刻の変更。docs/design/reservation.md §2）。
    // イベントは予約の突き合わせを早めるシグナルにすぎない（結果は予約の状態をAPIで読む）。
    // つなぎ直したときは、切れていた間の分を突き合わせで拾う
    const eventLoopB = new AbortController();
    const eventLoopBDone =
      options.mirakcBBaseUrl === undefined
        ? Promise.resolve()
        : runEventLoop({
            baseUrl: options.mirakcBBaseUrl,
            signal: eventLoopB.signal,
            log: log.child({ mirakc: 'B' }),
            backoffMinMs: timings.sseBackoffMinMs,
            backoffMaxMs: timings.sseBackoffMaxMs,
            idleTimeoutMs: timings.sseIdleTimeoutMs,
            onOpen: () => {
              void signalReservation(0);
            },
            onEvent: (event) => {
              for (const action of eventActions(event)) {
                // Bの番組情報が更新されたら、登録待ちの予約をすぐ登録し直す（定期の突き合わせを待たない）
                if (action.kind === 'epg') void signalReservation(timings.reconcileDebounceMs);
                if (action.kind !== 'reservation') continue;
                log.info({ event: event.name, ...event.data }, '予約録画のイベントを受けた');
                void signalReservation(timings.reconcileDebounceMs);
              }
            },
          });

    // 起動直後の突き合わせ（イベントを待たない）
    await signalReconcile(null, 0);
    await signalEpg(null, 0);
    await signalReservation(0);
    log.info(
      { reconcileEvery, epgEvery, retentionEvery, maintenanceTime, backupTime },
      'coordinatorを起動した',
    );

    return {
      deactivate: async (): Promise<void> => {
        eventLoop.abort();
        eventLoopB.abort();
        // 自分で録っている予約の受信を止める（次に動くcoordinatorが「途切れた」として録れた分を取り込む）
        await stopSelfRecording();
        await Promise.all([eventLoopDone, eventLoopBDone]);
        // 止まっている間はイベントを受けられないので、その出来事を残す（つなぎ直したときのevents_connectedと対になる）
        if (eventsConnected) {
          eventsConnected = false;
          await recordEvent(deps, {
            kind: 'events_disconnected',
            payload: { reason: 'stopped' },
          });
        }
        await Promise.all(workers.map((worker) => worker.close()));
        await mirror.stop();
        await keepCopyMirror.stop();
        await exportMirror.stop();
        await exportSync.idle();
        await queues.close();
      },
    };
  };

  const loop = (async () => {
    const { signal } = stopController;
    const aborted = () => signal.aborted;
    while (!aborted()) {
      const lock = await tryAcquireLock(redis, options.workerName, timings.lockTtlMs).catch(
        (error: unknown) => {
          log.warn({ err: error }, 'ロックを取れなかった');
          return null;
        },
      );
      if (lock === null) {
        await abortableSleep(timings.lockTtlMs / 3, signal);
        continue;
      }
      let running: Awaited<ReturnType<typeof activate>> | undefined;
      let cleanup: (() => Promise<void>) | undefined;
      try {
        running = await activate((close) => {
          cleanup = close;
        });
        activeResolve();
        while (!aborted()) {
          await abortableSleep(timings.lockTtlMs / 3, signal);
          if (aborted()) break;
          const kept = await lock.renew().catch(() => false);
          if (!kept) {
            log.error('coordinatorのロックを失った。待機に戻る');
            break;
          }
        }
      } catch (error) {
        log.error({ err: error }, 'coordinatorを動かせなかった');
        if (running === undefined) {
          await cleanup?.().catch((closeError: unknown) => {
            log.error({ err: closeError }, '起動の途中まで作ったキューを閉じられなかった');
          });
        }
        await abortableSleep(timings.lockTtlMs / 3, signal);
      } finally {
        await running?.deactivate().catch((error: unknown) => {
          log.error({ err: error }, 'coordinatorを止める途中でエラー');
        });
        await lock.release().catch(() => undefined);
      }
    }
  })();

  return {
    whenActive: () => active,
    stop: async () => {
      stopController.abort();
      await loop;
      await redis.quit().catch(() => undefined);
      await closeDb();
    },
  };
}
