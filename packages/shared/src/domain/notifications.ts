/**
 * 通知の種類。
 *
 * 画面とDiscordに出す見出しはここに1か所で持つ。kindはnotifications.kindにそのまま入る文字列で、
 * ここにない種類も表示は崩れない（見出しをkindにする）。
 *
 * @module
 */

/** 通知の種類の一覧 */
export const notificationKinds = [
  'low_space',
  'low_space_shortfall',
  'convert_failed',
  'overwrite_risk',
  'tuner_fault',
  'recording_down',
  'recording_recovered',
  'recording_repaired',
  'undecoded_recording',
  'storage_missing',
  'storage_recovered',
  'host_down',
  'host_recovered',
  'signal_errors',
  'retention_limit',
  'retention_path_rejected',
  'keep_copy_risk',
  'keep_copy_missed',
  'record_head_lost',
  'keep_copy_failed',
  'fallback_copy_missed',
  'fallback_copy_failed',
  // DR（放送画質）のまま残す設定（docs/design/dr-store.md §2.3）
  'dr_store_risk',
  'dr_store_missed',
  'dr_store_failed',
  'recording_lag',
  'detached_purge_failed',
  'backup_failed',
  'config_apply_failed',
  'cm_logo_mismatch',
  'series_regrouped',
  'gpu_lost',
  // 変換のエンコーダー（docs/design/encoders.md §5.2、§5.3）
  'encoder_unavailable',
  'software_fallback',
  // 通常の予約録画（docs/design/reservation.md §7.1）
  'reservation_failed',
  'reservation_partial',
  'reservation_not_registered',
  'reservation_conflict',
  'reservation_backend_down',
  // 録画のバックアップ（docs/design/export.md §8.3）
  'export_target_missing',
  'export_target_recovered',
  'export_target_full',
  'export_files_lost',
  'export_failed',
  'test',
] as const;

/** 通知の種類 */
export type NotificationKind = (typeof notificationKinds)[number];

/** 通知の種類ごとの見出し（画面とDiscordに出す） */
export const notificationTitles: Record<NotificationKind, string> = {
  low_space: '空き容量が少なくなりました',
  low_space_shortfall: '古い番組を削除しても空き容量が回復しません',
  convert_failed: '変換に失敗しました',
  overwrite_risk: 'DR（放送画質）の録画がまもなく上書きされます',
  tuner_fault: '全録が繰り返し止まっています',
  recording_down: '全録の録画が止まっています',
  recording_recovered: '全録の録画が再開しました',
  recording_repaired: '全録の録画データを修復しました',
  undecoded_recording: '録画の暗号を解除できていません',
  storage_missing: '録画先・保存先が見つかりません',
  storage_recovered: '録画先・保存先を再び認識しました',
  host_down: 'チューナーのあるマシンが応答しません',
  host_recovered: 'チューナーのあるマシンの応答が回復しました',
  signal_errors: '受信の状態が悪い番組があります',
  retention_limit: '1回の自動削除の上限に達しました',
  retention_path_rejected: '保存先の外にあるファイルは削除しませんでした',
  keep_copy_risk: '残した番組のDR（放送画質）がまもなく上書きされます',
  keep_copy_missed: '残した番組のDR（放送画質）が、残す前に上書きされました',
  record_head_lost: '番組の頭が上書きされ、一部のみの録画になりました',
  keep_copy_failed: '残した番組のDR（放送画質）を残す処理に失敗しました',
  fallback_copy_missed: '変換に失敗した番組のDR（放送画質）が、残す前に上書きされました',
  fallback_copy_failed: '変換に失敗した番組のDR（放送画質）を残す処理に失敗しました',
  dr_store_risk: 'DR（放送画質）を残す処理が遅れています',
  dr_store_missed: 'DR（放送画質）を残すことができなかった番組があります',
  dr_store_failed: 'DR（放送画質）を残すことができなかった番組があります',
  recording_lag: '全録の書き込みが遅れています',
  detached_purge_failed: '全録を解除した局のDR（放送画質）を削除できませんでした',
  backup_failed: '設定と番組情報のバックアップに失敗しました',
  config_apply_failed: '設定を反映できませんでした',
  cm_logo_mismatch: '局の透かしロゴが、登録したロゴと一致していない可能性があります',
  series_regrouped: '番組のシリーズを整理しました',
  gpu_lost: 'GPUを使用できなくなり、変換が停止しています',
  encoder_unavailable: '利用できるエンコーダーがなく、変換を開始できません',
  software_fallback: 'ハードウェアでの変換に失敗し、ソフトウェアでの変換が続いています',
  reservation_failed: '予約した番組を録画できませんでした',
  reservation_partial: '予約した番組を途中までしか録画できませんでした',
  reservation_not_registered: '予約録画のソフトに予約を登録できていません',
  reservation_conflict: '同じ時間帯の予約が多く、チューナーが足りません',
  reservation_backend_down: '予約録画のソフトが応答しません',
  export_target_missing: '録画のバックアップ先が見つかりません',
  export_target_recovered: '録画のバックアップ先を再び認識しました',
  export_target_full: '録画のバックアップ先の空き容量が不足しています',
  export_files_lost: '録画のバックアップ先でファイルが見つかりません',
  export_failed: '録画のバックアップに失敗しました',
  test: 'テスト通知',
};

/**
 * 管理コマンド`notify-test --kind`で試しに送れる種類。本物の通知と同じ文面の作りで、「テスト」と分かる形で1件送る
 * （実際の出来事に結びついた種類のみ。`test`は --kindを付けないときの通知）
 */
export const testableNotificationKinds = [
  'signal_errors',
  'convert_failed',
  'overwrite_risk',
  'fallback_copy_missed',
  'fallback_copy_failed',
  'dr_store_risk',
  'dr_store_missed',
  'dr_store_failed',
  'recording_lag',
  'low_space',
  'low_space_shortfall',
  'tuner_fault',
  'recording_down',
  'recording_recovered',
  'host_down',
  'host_recovered',
  'export_target_missing',
  'export_target_recovered',
  'export_target_full',
  'export_files_lost',
  'export_failed',
] as const satisfies readonly NotificationKind[];

/** 試しに送れる通知の種類 */
export type TestableNotificationKind = (typeof testableNotificationKinds)[number];

/**
 * 通知の見出しを得る
 *
 * @param kind 通知の種類（notifications.kind）
 * @returns 見出し。知らない種類はkindをそのまま返す
 */
export function notificationTitle(kind: string): string {
  return (notificationTitles as Record<string, string | undefined>)[kind] ?? kind;
}

/** 同じdedupe_keyの通知を送り直すまでの間隔（秒） */
export const NOTIFY_COOLDOWN_SECONDS = 30 * 60;

/**
 * coordinatorの起動で、送っていない通知を積み直す範囲（秒）。これより前に記録した通知は、状況が変わっている
 * 見込みが高い（解消した異常の知らせになる）ので、積み直さずに送らないままにする。
 * 6時間は、更新の前のバックアップから復元までの長さ（変換の待機が最大60分、作成とやり直しを含めて数時間）を覆う
 *
 * @see docs/design/release-update.md §8.2
 */
export const NOTIFY_REQUEUE_MAX_AGE_SECONDS = 6 * 3600;

/**
 * 送った印（`redisKeys.notifySent`）を残す長さ（秒）。積み直す範囲より長くし、範囲の中の通知は必ず印で照合できるようにする
 */
export const NOTIFY_SENT_MARK_TTL_SECONDS = 24 * 3600;
