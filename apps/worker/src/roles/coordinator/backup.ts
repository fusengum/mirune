/**
 * 設定と番組情報（DB）の毎日のバックアップ。
 *
 * coordinatorの定期のジョブとして、自動削除（`maintenance.time`）の少し前（既定03:30）に1本取り、世代を整理する。
 * 失敗したらDiscordに通知する。workerが止まっていて取れなかった日は、起動の約1分後に、最新のバックアップが
 * 26時間より古ければ追いつきの1本を取る。
 *
 * - キュー：`backup`（ペイロードは`@mirune/shared/queue`の`backupPayloadSchema`。値は持たない）
 * - ジョブを積む側：coordinator（`upsertJobScheduler`の定期のジョブと、起動時の{@link scheduleCatchUp}）
 * - 排他：Redisのロックで同時に1つだけ
 * - 再試行・失敗：ジョブは例外にせず、通知（`backup_failed`）して終わる。再試行は次の定期のジョブに任せる
 *
 * @see docs/design/download-backup.md §2
 * @module
 */
import { readSetting } from '@mirune/shared/db';
import { isBackupStale } from '@mirune/shared/domain';
import { jobIds, redisKeys } from '@mirune/shared/queue';
import {
  type BackupEntry,
  type BackupFailureKind,
  BackupError,
  type RotationResult,
  createBackup,
  listBackups,
  rotateBackups,
} from '../../adapters/pg-backup';
import type { Deps } from './deps';
import { tryAcquireLock } from './lock';
import { raiseNotification } from './notify';

/** 1回の確認で取る最長の時間より長くする */
const LOCK_TTL_MS = 45 * 60_000;
/** 起動してから、追いつきのバックアップを始めるまでの待ち（起動直後の混み合いを避ける） */
export const CATCH_UP_DELAY_MS = 60_000;

/** バックアップを取る契機。`scheduled`は定期のジョブ、`catch-up`は起動時の追いつき */
export type BackupReason = 'scheduled' | 'catch-up';

/** {@link runBackup}の結果 */
export interface BackupJobSummary {
  /** 取らなかった理由。取ったか失敗したときは`null` */
  skipped: 'disabled' | 'locked' | 'not-configured' | 'storage-missing' | null;
  /** 取れたバックアップ。取らなかったか失敗したときは`null` */
  created: BackupEntry | null;
  /** 世代の整理の結果。整理しなかったか失敗したときは`null` */
  rotation: RotationResult | null;
  /** バックアップの失敗の種類とメッセージ。失敗しなかったときは`null` */
  failure: { kind: BackupFailureKind; message: string } | null;
}

const empty = (skipped: BackupJobSummary['skipped']): BackupJobSummary => ({
  skipped,
  created: null,
  rotation: null,
  failure: null,
});

/**
 * 失敗の通知の本文を作る。ですます調で、何が起きたか、影響、確認してほしいことの順に書く。
 * 内部の言葉（pg_dump、DB）は書かない。詳しい原因はログにある。
 *
 * @param kind - バックアップの失敗の種類
 * @returns 通知の本文
 */
export function backupFailureMessage(kind: BackupFailureKind): string {
  const what: Record<BackupFailureKind, string> = {
    tool_missing: '設定と番組情報のバックアップを作成するためのプログラムが見つかりませんでした。',
    directory: 'バックアップの保存先に書き込めませんでした。',
    space: 'バックアップの保存先の空き容量が足りませんでした。',
    dump: '設定と番組情報の取り出しに失敗し、バックアップを作成できませんでした。',
    verify: '作成したバックアップの読み込みに失敗したため、バックアップを作成できませんでした。',
    restore: 'バックアップを作成できませんでした。',
    not_found: 'バックアップを作成できませんでした。',
  };
  const check: Record<BackupFailureKind, string> = {
    tool_missing: 'Miruneを最新の状態に更新して、もう一度お試しください。',
    directory: '保存先の設定と、書き込みの権限を確認してください。',
    space: '保存先の空き容量を確認してください。',
    dump: '詳しい原因はログに記録されています。ご確認ください。',
    verify: '保存先のディスクの状態を確認してください。',
    restore: '詳しい原因はログに記録されています。ご確認ください。',
    not_found: '詳しい原因はログに記録されています。ご確認ください。',
  };
  return `${what[kind]}新しいバックアップが作成されないため、故障したときは古いバックアップの時点までしか復元できません。${check[kind]}`;
}

/**
 * バックアップを1本取って、世代を整理する。同時に1つだけ（Redisのロック）。失敗したら通知する（例外にはしない。
 * 再試行は次の日の定期のジョブに任せる）。
 *
 * @param deps - coordinatorの依存（DB、Redis、ログ、現在時刻、バックアップの設定）
 * @param reason - バックアップを取る契機
 * @returns 取った結果。取らなかったときと失敗したときも理由を含む
 */
export async function runBackup(deps: Deps, reason: BackupReason): Promise<BackupJobSummary> {
  const { db, redis, log, now } = deps;
  const backup = deps.backup;
  if (backup === undefined) return empty('not-configured');
  if (reason === 'scheduled' && !(await readSetting(db, 'backup.enabled'))) {
    log.info('バックアップは設定で無効なので飛ばした');
    return empty('disabled');
  }

  // バックアップの保存先のディスクが外れているあいだは、ルートのディスクへ取らない（この回を飛ばす。ディスクが戻ってから取る）
  if (deps.storageGuard !== undefined && !(await deps.storageGuard.check('backup'))) {
    log.warn(
      { reason },
      '録画用のディスクが見つからないので、バックアップの回を飛ばした（バックアップの置き場）',
    );
    return empty('storage-missing');
  }

  const lock = await tryAcquireLock(redis, 'backup', LOCK_TTL_MS, redisKeys.backupLock);
  if (lock === null) {
    log.info({ reason }, 'バックアップは別の処理が動いているので飛ばした');
    return empty('locked');
  }
  const startedAt = Date.now();
  try {
    const at = now();
    const created = await createBackup({
      dir: backup.dir,
      databaseUrl: backup.databaseUrl,
      tools: backup.tools,
      now: at,
    });
    log.info(
      {
        reason,
        name: created.name,
        sizeBytes: created.sizeBytes,
        elapsedMs: Date.now() - startedAt,
      },
      'バックアップを取った',
    );
    // 世代の整理は、取れたあとで行う（取れなかったときに古い世代を減らさない）。整理の失敗は、バックアップの失敗にしない
    let rotation: RotationResult | null = null;
    try {
      const [daily, weekly] = await Promise.all([
        readSetting(db, 'backup.keep_daily'),
        readSetting(db, 'backup.keep_weekly'),
      ]);
      rotation = await rotateBackups(backup.dir, at, { daily, weekly });
      log.info(
        {
          kept: rotation.kept.length,
          removed: rotation.removed,
          partials: rotation.partialsRemoved,
        },
        'バックアップの世代を整理した',
      );
    } catch (error) {
      log.error(
        { err: error },
        'バックアップの世代を整理できなかった（取ったバックアップは残っている）',
      );
    }
    return { skipped: null, created, rotation, failure: null };
  } catch (error) {
    const kind: BackupFailureKind = error instanceof BackupError ? error.failure : 'dump';
    const message = error instanceof Error ? error.message : String(error);
    log.error({ err: error, reason, failure: kind }, 'バックアップを取れなかった');
    await raiseNotification(deps, {
      kind: 'backup_failed',
      severity: 'error',
      message: backupFailureMessage(kind),
      payload: { reason, failure: kind },
      dedupeKey: 'backup_failed',
    });
    return { skipped: null, created: null, rotation: null, failure: { kind, message } };
  } finally {
    await lock.release().catch(() => undefined);
  }
}

/**
 * 起動時に、最新のバックアップが古ければ（なければ）、追いつきの1本をキューに積む。
 *
 * @param deps - coordinatorの依存（DB、キュー、ログ、現在時刻、バックアップの設定）
 * @returns 積んだら`true`
 */
export async function scheduleCatchUp(deps: Deps): Promise<boolean> {
  const { db, queues, log, now } = deps;
  const backup = deps.backup;
  if (backup === undefined || !(await readSetting(db, 'backup.enabled'))) return false;
  let latest: Date | null = null;
  try {
    const { entries } = await listBackups(backup.dir);
    latest = entries.find((e) => e.kind === 'regular')?.at ?? null;
  } catch (error) {
    // 保存先を読めない状態は、取ろうとして失敗させ、通知で知らせる
    log.warn({ err: error }, 'バックアップの置き場を読めなかった');
  }
  if (!isBackupStale(latest, now())) return false;
  await queues.backup.add('backup', {}, { jobId: jobIds.backupCatchUp, delay: CATCH_UP_DELAY_MS });
  log.info({ latest }, '直近のバックアップが古いので、追いつきの1本を頼んだ');
  return true;
}
