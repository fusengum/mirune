/**
 * 「処理の状況」の「録画のバックアップ」の区画に出す内容を読む。DBと、全録の遅れの印（Redis）を読む。
 *
 * @see docs/design/export.md §8.2
 * @module
 */
import {
  type Database,
  loadActiveExports,
  loadExportTargetSummaries,
  loadProgramExportStates,
} from '@mirune/shared/db';
import { programBackupLine } from './export-messages';
import {
  EMPTY_EXPORT_STATUS,
  EXPORT_ACTIVE_LIMIT,
  type ExportProcessingStatus,
} from './export-status-wire';

/**
 * 「録画のバックアップ」の区画の内容を読む。バックアップ先がなければ出さない区画を返す
 *
 * @param db DB
 * @param held 全録の書き込みの遅れの印を読む関数（Redis）
 * @param now 現在時刻
 * @returns 区画の内容
 */
export async function loadExportStatus(
  db: Database,
  held: () => Promise<boolean>,
  now: Date,
): Promise<ExportProcessingStatus> {
  const summaries = await loadExportTargetSummaries(db, now);
  if (summaries.length === 0) return EMPTY_EXPORT_STATUS;
  const [active, hold] = await Promise.all([loadActiveExports(db), held()]);
  const pendingCount = summaries.reduce((total, s) => total + s.counts.pending, 0);
  return {
    visible: true,
    // 待ちもコピー中もなければ、止めているものはない
    held: hold && (active.length > 0 || pendingCount > 0),
    active: active.slice(0, EXPORT_ACTIVE_LIMIT).map((item) => ({
      targetId: item.targetId,
      targetName: item.targetName,
      mediaId: item.mediaId,
      programName: item.programName,
      channelName: item.channelName,
      startAt: item.startAt,
      durationMs: item.durationMs,
      broadcast: item.broadcast,
      percent: item.percent,
    })),
    pendingCount,
    failedCount: summaries.reduce((total, s) => total + s.counts.failed, 0),
    failures: summaries
      .filter((s) => s.counts.failed > 0)
      .map((s) => ({ targetId: s.target.id, targetName: s.target.name, count: s.counts.failed })),
  };
}

/**
 * 番組の詳細の「バックアップ済み（NAS）」の1行を読む。バックアップ先がない・この番組が対象でなければnull
 *
 * @param db DB
 * @param programId 番組の番号
 * @returns 1行の文。出さなければnull
 */
export async function getProgramBackupNote(
  db: Database,
  programId: number,
): Promise<string | null> {
  return programBackupLine(await loadProgramExportStates(db, programId));
}
