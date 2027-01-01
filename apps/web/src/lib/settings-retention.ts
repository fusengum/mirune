/**
 * 自動削除とバックアップの設定の読み書きと、直近のバックアップの一覧。
 *
 * 設定は`settings`に保存する。バックアップの一覧は、ディレクトリを読むだけで書き込まない。
 *
 * @module
 */
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  type Database,
  type DetachedRing,
  listDetachedRings,
  readSettings,
  writeSetting,
} from '@mirune/shared/db';
import { type BackupKind, parseBackupName } from '@mirune/shared/domain';

/** 自動削除とバックアップの設定 */
export interface RetentionSettings {
  /** 自動削除を行うか */
  retentionEnabled: boolean;
  /** 空き容量のしきい値（%）。これを下回ると古いものから削除する */
  freeThresholdPercent: number;
  /** 1回の自動削除で削除する番組数の上限 */
  maxDeletesPerRun: number;
  /** メンテナンスの時刻（`HH:MM`） */
  maintenanceTime: string;
  /** バックアップを行うか */
  backupEnabled: boolean;
  /** バックアップの時刻（`HH:MM`） */
  backupTime: string;
  /** 日次のバックアップを残す数 */
  keepDaily: number;
  /** 週次のバックアップを残す数 */
  keepWeekly: number;
}

/**
 * 自動削除とバックアップの設定を読む。
 *
 * @param db - DBの接続
 * @returns 設定
 */
export async function loadRetentionSettings(db: Database): Promise<RetentionSettings> {
  const [
    retentionEnabled,
    freeThresholdPercent,
    maxDeletesPerRun,
    maintenanceTime,
    backupEnabled,
    backupTime,
    keepDaily,
    keepWeekly,
  ] = await readSettings(db, [
    'retention.enabled',
    'storage.free_threshold_percent',
    'retention.max_deletes_per_run',
    'maintenance.time',
    'backup.enabled',
    'backup.time',
    'backup.keep_daily',
    'backup.keep_weekly',
  ]);
  return {
    retentionEnabled,
    freeThresholdPercent,
    maxDeletesPerRun,
    maintenanceTime,
    backupEnabled,
    backupTime,
    keepDaily,
    keepWeekly,
  };
}

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** 自動削除とバックアップの設定の保存の入力のスキーマ */
export const retentionSaveSchema = z.object({
  retentionEnabled: z.boolean(),
  freeThresholdPercent: z.number().min(0).max(100),
  maxDeletesPerRun: z.number().int().positive().max(10_000),
  maintenanceTime: hhmm,
  backupEnabled: z.boolean(),
  backupTime: hhmm,
  keepDaily: z.number().int().min(1).max(60),
  keepWeekly: z.number().int().min(0).max(52),
});
export type RetentionSave = z.infer<typeof retentionSaveSchema>;

/**
 * 自動削除とバックアップの設定を保存する。
 *
 * @param db - DBの接続
 * @param input - 保存する設定
 */
export async function saveRetentionSettings(db: Database, input: RetentionSave): Promise<void> {
  await writeSetting(db, 'retention.enabled', input.retentionEnabled);
  await writeSetting(db, 'storage.free_threshold_percent', input.freeThresholdPercent);
  await writeSetting(db, 'retention.max_deletes_per_run', input.maxDeletesPerRun);
  await writeSetting(db, 'maintenance.time', input.maintenanceTime);
  await writeSetting(db, 'backup.enabled', input.backupEnabled);
  await writeSetting(db, 'backup.time', input.backupTime);
  await writeSetting(db, 'backup.keep_daily', input.keepDaily);
  await writeSetting(db, 'backup.keep_weekly', input.keepWeekly);
}

/** バックアップのファイル1つ */
export interface BackupItem {
  /** ファイル名 */
  name: string;
  kind: BackupKind;
  /** バックアップを作った時刻（ファイル名から読む） */
  at: Date;
  sizeBytes: number;
}

/**
 * 直近のバックアップを読む（新しい順）。
 * 名前が形に合うファイルのみ数える（シンボリックリンクは出さない）
 *
 * @param dir - バックアップのディレクトリ。webから見えなければundefined
 * @param limit - 返す件数の上限
 * @returns バックアップ。ディレクトリが見えない・読めないときはnull
 */
export async function listRecentBackups(
  dir: string | undefined,
  limit = 10,
): Promise<BackupItem[] | null> {
  if (dir === undefined) return null;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  const items: BackupItem[] = [];
  for (const name of names) {
    const parsed = parseBackupName(name);
    if (parsed === null) continue;
    const info = await lstat(join(dir, name)).catch(() => null);
    if (info?.isFile() !== true) continue;
    items.push({ name, kind: parsed.kind, at: parsed.at, sizeBytes: info.size });
  }
  items.sort((a, b) => b.at.getTime() - a.at.getTime());
  return items.slice(0, limit);
}

export type { DetachedRing };
/** 全録から切り離された（設定から外れた局の）録画先の一覧を読む。 */
export const loadDetachedRings = listDetachedRings;
