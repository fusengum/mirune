/**
 * 画面からの更新の見込みから、確認の画面の表示と「更新を開始する」を押せるかを決める。副作用なし（クライアントの部品から使う）。
 *
 * 全録の再作成が必要か判定できない見込みでは、「本体のみ」か「全録も」を選択するまで実行できない。「全録も」は、
 * 確認のチェック「録画が中断することを確認しました」がなければ実行できない（利用者の同意なく全録を止めない）。
 *
 * @see docs/design/release-update.md §7.2
 * @module
 */
import { type UpdatePlan, updateVersionSchema } from '@mirune/shared/domain';
import {
  BACKUP_UNAVAILABLE_TEXT,
  SOURCE_CHANGED_TEXT,
  planBuildText,
  planConvertText,
  planDiskText,
  planMigrationText,
  planPlaybackText,
  PLAN_RESERVE_TEXT,
} from './release-messages';

/** 全録の扱いの選択。null：まだ選択していない、body：本体のみ、recording：全録も */
export type RecordingChoice = 'body' | 'recording' | null;

/** 確認の画面の状態 */
export interface PlanSelection {
  /** 全録の扱いの選択 */
  choice: RecordingChoice;
  /** 「録画が中断することを確認しました」 */
  confirmed: boolean;
  /** 変換中の番組の完了を待機するか */
  waitConvert: boolean;
}

/**
 * 全録の扱いの選択が必要か。再作成が必要か、判定できない項目があるとき
 *
 * @param plan 見込み
 * @returns 選択が必要ならtrue
 */
export function needsRecordingChoice(plan: UpdatePlan): boolean {
  const state = plan.plan.recording.state;
  return state === 'needed' || state === 'unknown';
}

/**
 * 更新を開始できない理由（空き容量、バックアップの保存先、ソースの変更）
 *
 * @param plan 見込み
 * @returns 理由の文。なければ空
 */
export function planBlockers(plan: UpdatePlan): string[] {
  const out: string[] = [];
  const { disk, info } = plan.plan;
  if (disk.enough === false) {
    const text = planDiskText(disk);
    if (text !== null) out.push(text);
  }
  if (info?.backup.available === false) out.push(BACKUP_UNAVAILABLE_TEXT);
  if (plan.source.kind === 'git' && plan.source.clean === false) out.push(SOURCE_CHANGED_TEXT);
  return out;
}

/**
 * 見込みの各行（変換中、視聴中、予約録画中、作成するイメージ、データベース、空き容量）
 *
 * @param plan 見込み
 * @param waitConvert 変換中の番組の完了を待機するか
 * @returns 表示する文の一覧
 */
export function planLines(plan: UpdatePlan, waitConvert: boolean): string[] {
  const { info, build, migrations, disk } = plan.plan;
  const lines: string[] = [];
  if (info?.convert != null && info.convert.active > 0 && plan.plan.workerReplaced) {
    lines.push(planConvertText(info.convert.active, info.convert.etaSec, waitConvert));
  }
  if (info?.playback != null && info.playback.active > 0) {
    lines.push(planPlaybackText(info.playback.active));
  }
  if (info?.reserveRecording === true) lines.push(PLAN_RESERVE_TEXT);
  const buildLine = planBuildText(build.services.length, build.lastSeconds);
  if (buildLine !== null) lines.push(buildLine);
  const migration = planMigrationText(migrations.pending);
  if (migration !== null) lines.push(migration);
  if (disk.enough === true) {
    const diskLine = planDiskText(disk);
    if (diskLine !== null) lines.push(diskLine);
  }
  return lines;
}

/**
 * 依頼に含める全録の扱い。全録のみの更新は常に含め、そのほかは「全録も」を選択したときのみ含める
 *
 * @param plan 見込み
 * @param recordingOnly 全録のみの更新か
 * @param selection 確認の画面の状態
 * @returns 全録の再作成を含めるならtrue
 */
export function includeRecordingOf(
  plan: UpdatePlan,
  recordingOnly: boolean,
  selection: PlanSelection,
): boolean {
  if (recordingOnly) return true;
  return needsRecordingChoice(plan) && selection.choice === 'recording';
}

/**
 * 「更新を開始する」を押せるか
 *
 * @param plan 見込み
 * @param recordingOnly 全録のみの更新か
 * @param selection 確認の画面の状態
 * @returns 押せればtrue
 */
export function canStartUpdate(
  plan: UpdatePlan,
  recordingOnly: boolean,
  selection: PlanSelection,
): boolean {
  if (planBlockers(plan).length > 0) return false;
  if (recordingOnly) return needsRecordingChoice(plan) && selection.confirmed;
  if (!needsRecordingChoice(plan)) return true;
  if (selection.choice === 'body') return true;
  return selection.choice === 'recording' && selection.confirmed;
}

/**
 * 現在のバージョンの、比べられる部分（`0.12.0-3-gabc`の`0.12.0`）。比べられない（開発版）ならnull
 *
 * @param version 表示用のバージョン
 * @returns `0.12.0`の形。なければnull
 */
export function baseVersion(version: string): string | null {
  const base = version.split(/[-+]/)[0] ?? '';
  return updateVersionSchema.safeParse(base).success ? base : null;
}
