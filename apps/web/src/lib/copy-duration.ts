/**
 * 残した番組のDR（放送画質）のコピーの長さの見張り。
 *
 * 再生は、行の長さ（`program_media.duration_ms`）をそのまま全長としてstreamerとプレーヤーに渡す。行の長さが番組の長さより
 * 明らかに短ければ、行の値が狂っている（コピーの登録か突き合わせの不具合）。値の決め方はworker側で正しくするので、
 * webは推測で補わず、ログに警告を残すだけにする（補うと、狂った行に気づけない。番組の長さは放送予定の長さで、
 * 途中までしか録れていない記録の長さとは違うので、代わりに使うと全長を間違える）。
 *
 * @module
 */

/** コピーの長さが、番組の長さのこの割合に満たなければ、明らかに短いとみなす */
export const COPY_DURATION_MIN_RATIO = 0.5;

/**
 * 行の長さが番組の長さより明らかに短いか判定する。どちらかが分からない（null、0以下）ときは判定しない
 *
 * @param copyDurationMs コピーの行の長さ（ミリ秒）
 * @param programDurationMs 番組の長さ（ミリ秒）
 * @returns 明らかに短ければtrue
 */
export function isCopyDurationSuspicious(
  copyDurationMs: number | null,
  programDurationMs: number | null,
): boolean {
  if (copyDurationMs === null || programDurationMs === null) return false;
  if (!(copyDurationMs > 0) || !(programDurationMs > 0)) return false;
  return copyDurationMs < programDurationMs * COPY_DURATION_MIN_RATIO;
}

/** コピーの長さの警告に載せる内容 */
export interface CopyDurationWarning {
  /** コピーの行（`program_media`）のID */
  mediaId: number;
  /** 番組のID */
  programId: number;
  /** コピーの行の長さ（ミリ秒） */
  copyDurationMs: number;
  /** 番組の長さ（ミリ秒） */
  programDurationMs: number;
}

/**
 * 警告のログの1行（JSON）を作る
 *
 * @param entry 警告に載せる内容
 * @param at 警告の時刻
 * @returns JSONの1行
 */
export function copyDurationWarnLine(entry: CopyDurationWarning, at: Date = new Date()): string {
  return JSON.stringify({
    level: 'warn',
    event: 'broadcast_copy_duration_short',
    at: at.toISOString(),
    ...entry,
    msg: 'DRのコピーの長さが番組の長さより明らかに短い（行の値が古い可能性）',
  });
}

/**
 * コピーの長さが明らかに短ければ、ログに警告を出す。長さが分からないときは何もしない
 *
 * @param entry コピーの行と番組の、IDと長さ（ミリ秒）
 */
export function warnIfCopyDurationShort(entry: {
  mediaId: number;
  programId: number;
  copyDurationMs: number | null;
  programDurationMs: number | null;
}): void {
  const { copyDurationMs, programDurationMs } = entry;
  if (copyDurationMs === null || programDurationMs === null) return;
  if (!isCopyDurationSuspicious(copyDurationMs, programDurationMs)) return;
  console.warn(
    copyDurationWarnLine({
      mediaId: entry.mediaId,
      programId: entry.programId,
      copyDurationMs,
      programDurationMs,
    }),
  );
}
