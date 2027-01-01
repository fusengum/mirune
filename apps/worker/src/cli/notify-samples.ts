/**
 * 管理コマンド`notify-test --kind`の見本。本物の通知と同じ本文の関数（roles/coordinator）に、見本の局名・番組名・数を
 * 渡して作る。重さ（severity）も本物と同じ。実際の出来事ではないので、題名に【テスト】を付け、本文の先頭に断りを添える。
 *
 * @example
 * ```sh
 * mirune admin notify-test --kind convert_failed
 * ```
 * @module
 */
import { type TestableNotificationKind, jstDateKey, jstDateLabel } from '@mirune/shared/domain';
import type { DiscordSeverity } from '../adapters/discord';
import { downMessage, recoveredMessage } from '../roles/coordinator/health';
import { hostDownMessage, hostRecoveredMessage } from '../roles/coordinator/host-health';
import {
  convertFailedMessage,
  drStoreFailedMessage,
  drStoreMissedMessage,
  drStoreRiskMessage,
  exportFailedMessage,
  exportFilesLostMessage,
  exportTargetFullMessage,
  exportTargetMissingMessage,
  exportTargetRecoveredMessage,
  fallbackCopyFailedMessage,
  fallbackCopyMissedMessage,
  lowSpaceMessage,
  lowSpaceShortfallMessage,
  overwriteRiskMessage,
  recordingLagMessage,
  signalErrorsMessage,
  tunerFaultMessage,
} from '../roles/coordinator/notify-messages';

/** テストの通知の題名の先頭に付けるマーカー */
export const TEST_TITLE_PREFIX = '【テスト】';
/** テストの通知の本文の先頭に添える断り */
export const TEST_MESSAGE_PREFIX = 'これは通知のテストです。実際の出来事ではありません。';

const CHANNEL = 'サンプル局';
const PROGRAM = 'サンプル番組';
const TARGET = 'サンプルのバックアップ先';
const MINUTE = 60_000;

/** 見本の通知 */
export interface SampleNotification {
  /** 通知の重さ。本物と同じ */
  severity: DiscordSeverity;
  /** 本物と同じ組み立ての本文（断りは付いていない） */
  message: string;
}

/**
 * 通知の種類ごとの見本を作る。
 *
 * @param kind - 通知の種類
 * @param now - 見本の日付の基準にする現在時刻。既定は現在時刻
 * @returns 重さと、本物と同じ組み立ての本文
 */
export function sampleNotification(
  kind: TestableNotificationKind,
  now: Date = new Date(),
): SampleNotification {
  const capacity = { freeBytes: 80e9, totalBytes: 1000e9 };
  switch (kind) {
    case 'signal_errors':
      return {
        severity: 'warning',
        message: signalErrorsMessage({
          channelName: CHANNEL,
          // 本物は前の日の分を翌朝に知らせるので、見本も前の日にする
          dateLabel: jstDateLabel(jstDateKey(new Date(now.getTime() - 24 * 60 * MINUTE))),
          programs: 3,
          cause: 'reception',
          worst: { programName: PROGRAM, tei: 4500, ccErrors: 1800, perMinute: 52.5 },
          remote: null,
        }),
      };
    case 'convert_failed':
      return { severity: 'error', message: convertFailedMessage(PROGRAM, 'keeping') };
    case 'fallback_copy_missed':
      return { severity: 'warning', message: fallbackCopyMissedMessage(PROGRAM) };
    case 'fallback_copy_failed':
      return { severity: 'error', message: fallbackCopyFailedMessage(PROGRAM, 3) };
    case 'dr_store_risk':
      return {
        severity: 'warning',
        message: drStoreRiskMessage({
          channelName: CHANNEL,
          count: 3,
          nearestProgramName: PROGRAM,
        }),
      };
    case 'dr_store_missed':
      return { severity: 'warning', message: drStoreMissedMessage(CHANNEL, 3) };
    case 'dr_store_failed':
      return { severity: 'error', message: drStoreFailedMessage(CHANNEL, 3) };
    case 'recording_lag':
      return { severity: 'warning', message: recordingLagMessage([CHANNEL]) };
    case 'overwrite_risk':
      return {
        severity: 'warning',
        message: overwriteRiskMessage({
          channelName: CHANNEL,
          programName: PROGRAM,
          minutes: 90,
          status: 'queued',
        }),
      };
    case 'low_space':
      return {
        severity: 'warning',
        message: lowSpaceMessage({
          capacity,
          thresholdPercent: 10,
          enabled: true,
          plannedCount: 5,
          plannedBytes: 20e9,
        }),
      };
    case 'low_space_shortfall':
      return {
        severity: 'error',
        message: lowSpaceShortfallMessage({
          deleted: 5,
          capacity,
          thresholdPercent: 10,
          notDeleted: 0,
        }),
      };
    case 'tuner_fault':
      return { severity: 'error', message: tunerFaultMessage(CHANNEL, null) };
    case 'recording_down':
      return {
        severity: 'error',
        message: downMessage({ reason: 'not_recording', names: [CHANNEL] }, 10 * MINUTE),
      };
    case 'recording_recovered':
      return { severity: 'info', message: recoveredMessage(12 * MINUTE) };
    case 'host_down':
      return {
        severity: 'error',
        message: hostDownMessage({
          label: 'サンプルのマシン',
          channelNames: [CHANNEL],
          reserve: true,
          reserveOnly: false,
          elapsedMs: 10 * MINUTE,
        }),
      };
    case 'host_recovered':
      return {
        severity: 'info',
        message: hostRecoveredMessage('サンプルのマシン', 12 * MINUTE),
      };
    case 'export_target_missing':
      return {
        severity: 'warning',
        message: exportTargetMissingMessage({ targetName: TARGET, hours: 24, waiting: 3 }),
      };
    case 'export_target_recovered':
      return {
        severity: 'info',
        message: exportTargetRecoveredMessage({ targetName: TARGET, waiting: 3 }),
      };
    case 'export_target_full':
      return {
        severity: 'warning',
        message: exportTargetFullMessage({ targetName: TARGET, freeBytes: 0.5e9 }),
      };
    case 'export_files_lost':
      return {
        severity: 'warning',
        message: exportFilesLostMessage({
          targetName: TARGET,
          missing: 3,
          recopy: 2,
          lost: 1,
          suspect: false,
        }),
      };
    case 'export_failed':
      return {
        severity: 'error',
        message: exportFailedMessage({ targetName: TARGET, count: 3, newestProgramName: PROGRAM }),
      };
  }
}
