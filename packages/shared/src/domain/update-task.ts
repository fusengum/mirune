/**
 * 画面からの更新の作業（`setup_tasks`の`update-plan`・`update-apply`・`update-rollback`）の入力・進み具合・結果の形。
 *
 * webが入力を書き、guard（`deploy/storage/update-task.sh`）が実行役のコンテナを起動し、実行役
 * （`deploy/storage/update-run.sh`）が進み具合と結果を書く。画面はこの形で読む。副作用のない定義のみを持つ。
 *
 * @see docs/design/release-update.md §7
 * @module
 */
import { z } from 'zod';

/** 更新の作業の種類 */
export const updateTaskKinds = ['update-plan', 'update-apply', 'update-rollback'] as const;
/** 更新の作業の種類の型 */
export type UpdateTaskKind = (typeof updateTaskKinds)[number];

/**
 * 更新の作業か
 *
 * @param kind `setup_tasks`の`kind`
 * @returns 更新の作業ならtrue
 */
export function isUpdateTaskKind(kind: string): kind is UpdateTaskKind {
  return (updateTaskKinds as readonly string[]).includes(kind);
}

/**
 * 更新先のバージョン（`0.12.0`の形。先頭の`v`は付けない）。guardも同じ形で確かめ、`--to v<版>`にする
 */
export const updateVersionSchema = z.string().regex(/^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/);

/** 見込みの作業の入力 */
export const updatePlanParamsSchema = z.object({
  /** 見込みを作る更新先 */
  version: updateVersionSchema,
  /** 依頼したときのバージョン（表示用） */
  fromVersion: z.string().max(64).optional(),
});

/** 実行の作業の入力。真偽値は、guardがJSONの真偽値のみを受け付ける（文字列の`"true"`は失敗にする） */
export const updateApplyParamsSchema = z.object({
  version: updateVersionSchema,
  /** 全録の再作成を含めるか。`true`のときのみ`--include-recording`を渡す */
  includeRecording: z.boolean(),
  /** 変換中の番組の完了を待機するか。`false`のときのみ`--no-wait-convert`を渡す */
  waitConvert: z.boolean(),
  fromVersion: z.string().max(64).optional(),
});
export type UpdateApplyParams = z.infer<typeof updateApplyParamsSchema>;

/**
 * 変換の完了の待機をやめる依頼の印（`params.skipConvertWait`）。webが実行中の作業の`params`に追加し、実行役
 * （`update-run.sh`）が待機の間に読んで、update.shに待機をやめさせる。値はJSONの真偽値の`true`のみを印とする
 *
 * @see docs/design/release-update.md §7.3
 */
export const SKIP_CONVERT_WAIT_PARAM = 'skipConvertWait';

/**
 * 元のバージョンへの復元の作業の入力。guardは`restoreDatabase`がJSONの真偽値の`true`のときのみ
 * `--restore-database`を渡す。戻す先のバージョンは受け取らない（実行役が`.update-state`の記録から決める。表示用に残す）
 */
export const updateRollbackParamsSchema = z.object({
  /** データベースも更新の直前のバックアップから戻すか */
  restoreDatabase: z.boolean(),
  /** 戻す先のバージョン（表示用。記録の値のまま） */
  version: z.string().max(64).nullable(),
  fromVersion: z.string().max(64).optional(),
});
export type UpdateRollbackParams = z.infer<typeof updateRollbackParamsSchema>;

/**
 * 元のバージョンに復元できるか（`settings`の`release.rollback`）。webは`.update-state`を読めないので、update.shが
 * 更新の終わり（成功のとき）と、コンテナに触れたあとの失敗のときに書き、復元のあとにnullにする
 * （docs/design/release-update.md §8.2）。形が違えばnull（復元できない）として読む
 */
export const updateRollbackStateSchema = z.object({
  /** 復元に使用できる（ソースの位置があり、まだ復元しておらず、必要ならバックアップがある） */
  available: z.boolean(),
  /** 戻す先のバージョン（更新の前のバージョン） */
  version: z.string().max(64).nullable(),
  /** 更新先のバージョン */
  toVersion: z.string().max(64).nullable(),
  /** 更新がマイグレーションを適用していた（データベースも戻す必要がある） */
  databaseRestore: z.boolean(),
  /** 更新の直前のバックアップの時刻（ISO 8601）。バックアップがなければnull */
  backupAt: z.string().max(40).nullable(),
  /** 記録が、途中で失敗した更新のものか */
  failedUpdate: z.boolean(),
  recordedAt: z.string().max(40),
});
export type UpdateRollbackState = z.infer<typeof updateRollbackStateSchema>;

/**
 * 進み具合の段の鍵。self-update.shとupdate.shが`UPDATE_PROGRESS_FD`に書く鍵
 * （docs/design/release-update.md §6.2）。知らない鍵は画面で「確認中」にまとめる
 */
export const updateStepKeySchema = z.string().regex(/^[a-z][a-z-]{0,39}$/);

/** 段の状態 */
export const updateStepStateSchema = z.enum(['running', 'done', 'failed']);

/** 進み具合（`setup_tasks.progress`）。実行役が書く */
export const updateProgressSchema = z.object({
  /** running：実行中、restarting：本体の再作成中（webが数十秒停止する） */
  phase: z.enum(['starting', 'running', 'restarting']).optional(),
  /** 始まった順の段 */
  steps: z.array(z.object({ key: updateStepKeySchema, state: updateStepStateSchema })).optional(),
  /** 最後の表示の文（端末に出る文。画面にはそのまま出さない） */
  message: z.string().nullable().optional(),
  toVersion: z.string().nullable().optional(),
  /** 本体の再作成を始めた時刻（ISO 8601）。始めていなければnull */
  webDownSince: z.string().nullable().optional(),
  /** ここまでの警告の数 */
  warningCount: z.number().int().nonnegative().optional(),
  /**
   * 変換の完了の待機の間の状況（update.shが管理コマンド`update info`で読む）。待機していない間と、読めないときはnull。
   * `etaSec`は変換中の番組のうち最も長い残りの目安（秒）で、まだ目安がなければnull
   */
  convertWait: z
    .object({ active: z.number().int().nonnegative(), etaSec: z.number().nonnegative().nullable() })
    .nullable()
    .optional(),
});
export type UpdateProgress = z.infer<typeof updateProgressSchema>;

/**
 * 実行中の作業が、変換の完了を待機している段か（進み具合の最後の段が`convert-wait`で実行中）。
 * 「待機せずに続行する」を受け付けるのは、この間のみ
 *
 * @param task 作業の状態と進み具合
 * @param task.status 作業の状態（`setup_tasks.status`）
 * @param task.progress 進み具合
 * @returns 待機している段ならtrue
 */
export function isWaitingConvert(task: { status: string; progress: UpdateProgress }): boolean {
  const last = task.progress.steps?.at(-1);
  return task.status === 'running' && last?.key === 'convert-wait' && last.state === 'running';
}

/** 管理コマンド`update info`の値（見込みに含まれる）。古いバージョンでは読めずにnull */
export const updateInfoSchema = z.object({
  convert: z
    .object({
      active: z.number().int().nonnegative(),
      queued: z.number().int().nonnegative(),
      etaSec: z.number().nullable(),
    })
    .nullable(),
  playback: z.object({ active: z.number().int().nonnegative() }).nullable(),
  reserveRecording: z.boolean().nullable(),
  migrations: z.object({ applied: z.number().int().nullable() }).optional(),
  backup: z.object({ available: z.boolean().nullable() }),
});

/** update.sh --planの見込み（docs/design/release-update.md §7.2） */
export const updatePlanBodySchema = z.object({
  recording: z.object({
    /** needed：再作成が必要、none：不要、unknown：判定できない項目がある、absent：全録のコンテナがない */
    state: z.enum(['needed', 'none', 'unknown', 'absent']),
    changes: z.array(z.string()),
    unknown: z.array(z.string()),
    /** 全録する局の数。読めなければnull */
    stations: z.number().int().nullable(),
  }),
  build: z.object({
    /** 作成するイメージ（web、worker、asr、guard、mirakc-a） */
    services: z.array(z.string()),
    /** 前回の作成に要した秒数。なければnull */
    lastSeconds: z.number().int().nullable(),
  }),
  workerReplaced: z.boolean(),
  migrations: z.object({
    applied: z.number().int().nullable(),
    total: z.number().int().nullable(),
    pending: z.number().int().nullable(),
  }),
  disk: z.object({
    availableKb: z.number().int().nullable(),
    requiredKb: z.number().int(),
    enough: z.boolean().nullable(),
    /** 空きが足りないが、使用していないビルドキャッシュを作成の前に整理すれば足りるか（古いupdate.shにはない） */
    cleanup: z.boolean().optional(),
    /** 整理できるビルドキャッシュ（KB）。分からなければnull */
    reclaimableKb: z.number().int().nullable().optional(),
    /** イメージの合計（KB）。分からなければnull */
    imagesKb: z.number().int().nullable().optional(),
    /** ビルドキャッシュの合計（KB）。分からなければnull */
    buildCacheKb: z.number().int().nullable().optional(),
  }),
  info: updateInfoSchema.nullable(),
  warnings: z.number().int().nonnegative(),
});

/** self-update.sh --planの出力（取得したリリースの情報と見込み） */
export const updatePlanSchema = z.object({
  current: z.string(),
  target: z.string(),
  tag: z.string(),
  minUpdateFrom: z.string(),
  /** 更新の前に読む事項（リリースの目録の`beforeUpdate`） */
  beforeUpdate: z.string(),
  source: z.object({ kind: z.enum(['git', 'release']), clean: z.boolean().nullable() }),
  plan: updatePlanBodySchema,
});
export type UpdatePlan = z.infer<typeof updatePlanSchema>;

/**
 * 失敗の種類。update_failed：更新のコマンドが失敗した、update_interrupted：実行役が途中で停止した、
 * update_invalid：入力の形が違う、update_unavailable：実行役を起動できなかった・この環境では実行できない
 */
export const updateFailureReasons = [
  'update_failed',
  'update_interrupted',
  'update_invalid',
  'update_unavailable',
] as const;

/** 作業の結果（`setup_tasks.result`）。実行役かguardが書く */
export const updateResultSchema = z.object({
  kind: z.enum(updateTaskKinds),
  /** done：完了、warning：完了したが確認が必要な点がある、failed：失敗 */
  outcome: z.enum(['done', 'warning', 'failed']),
  reason: z.enum(updateFailureReasons).nullable().optional(),
  /** 更新のコマンドの終了コード。起動していなければnull */
  code: z.number().int().nullable().optional(),
  /** 最後の段の鍵 */
  lastStep: z.string().nullable().optional(),
  /** 警告の文（端末に出た文） */
  warnings: z.array(z.string()).optional(),
  /** 全録の変更が見つかったが、再作成しなかった（「全録の更新が残っています。」） */
  recordingPending: z.boolean().optional(),
  /** この更新で全録を再作成した */
  recordingRecreated: z.boolean().optional(),
  /** ログの末尾（200行まで） */
  logTail: z.string().optional(),
  /** 元のバージョンに復元した（復元の作業、またはwebが応答しないときの更新の自動の復元） */
  rolledBack: z.boolean().optional(),
  /** 復元した先のバージョン */
  rolledBackTo: z.string().nullable().optional(),
  /** 復元でデータベースも戻した */
  databaseRestored: z.boolean().optional(),
  /** 見込み（update-planのみ） */
  plan: z.unknown().optional(),
});
export type UpdateResult = z.infer<typeof updateResultSchema>;
