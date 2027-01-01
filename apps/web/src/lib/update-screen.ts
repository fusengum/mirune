/**
 * 「Miruneの更新」（`/settings/update`）の一番上に表示する状態を決める。
 *
 * 一般的なソフトウェアの更新の画面と同じく、今の状態を1つだけ大きく表示する。優先の順は、実行中の更新か復元、
 * 確認の未設定、新しいバージョンあり、未確認、確認の失敗、最新。
 *
 * 終わった更新か復元の作業から、結果の要約（{@link taskOutcome}）も作る（「前回の更新」の見出しとベル・ホームの知らせで使う）。
 *
 * @see docs/design/release-update.md §7.6
 * @module
 */
import type { UpdateOutcome, UpdateTaskView } from './update-requests';
import {
  CHECK_FAILED_TITLE,
  NEVER_CHECKED_TEXT,
  NOT_CONFIGURED_TEXT,
  ROLLBACK_RUNNING_TITLE,
  UPDATE_RUNNING_TITLE,
  UP_TO_DATE_TITLE,
  newVersionText,
} from './release-messages';

/** 一番上の状態の種類 */
export type UpdateHeadlineKind =
  'running' | 'not-configured' | 'available' | 'never-checked' | 'check-failed' | 'latest';

/** 一番上の状態 */
export interface UpdateHeadline {
  kind: UpdateHeadlineKind;
  /** 大きく表示する文 */
  title: string;
}

/**
 * 一番上に表示する状態を決める
 *
 * @param input 画面の状態
 * @param input.running 実行中の更新か復元の種類。実行中でなければnull
 * @param input.configured 新しいバージョンの確認の取得元が設定されているか
 * @param input.checked 一度でも確認したか（`release.latest`があるか）
 * @param input.checkOk 最後の確認が成功したか
 * @param input.newVersion 新しいバージョン（`0.12.0`の形）。なければnull
 * @returns 一番上の状態
 */
export function updateHeadline(input: {
  running: 'update-apply' | 'update-rollback' | null;
  configured: boolean;
  checked: boolean;
  checkOk: boolean;
  newVersion: string | null;
}): UpdateHeadline {
  if (input.running !== null) {
    return {
      kind: 'running',
      title: input.running === 'update-rollback' ? ROLLBACK_RUNNING_TITLE : UPDATE_RUNNING_TITLE,
    };
  }
  if (!input.configured) return { kind: 'not-configured', title: NOT_CONFIGURED_TEXT };
  if (input.newVersion !== null) {
    return { kind: 'available', title: newVersionText(input.newVersion) };
  }
  if (!input.checked) return { kind: 'never-checked', title: NEVER_CHECKED_TEXT };
  if (!input.checkOk) return { kind: 'check-failed', title: CHECK_FAILED_TITLE };
  return { kind: 'latest', title: UP_TO_DATE_TITLE };
}

/**
 * 終わった更新か復元の作業の結果の要約。失敗と、webが応答しなかったための自動の復元は`failed`にする
 *
 * @param task 終わった作業（`done`か`failed`）
 * @returns 結果の要約
 */
export function taskOutcome(task: UpdateTaskView): UpdateOutcome {
  const result = task.result;
  const outcome = task.status === 'failed' || result === null ? 'failed' : result.outcome;
  const autoRolledBack = task.kind === 'update-apply' && result?.rolledBack === true;
  return {
    taskId: task.id,
    kind: task.kind === 'update-rollback' ? 'update-rollback' : 'update-apply',
    outcome: autoRolledBack ? 'failed' : outcome,
    version: task.version ?? task.progress.toVersion ?? null,
    warningCount: result?.warnings?.length ?? 0,
    autoRolledBackTo: autoRolledBack ? (result.rolledBackTo ?? null) : null,
  };
}
