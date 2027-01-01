/**
 * 保存の前の確認の警告に、予約の数・未変換の番組の数を足す。画面の見積もりとサーバーが同じ関数を使う。
 *
 * @module
 */
import { DEFER_LEAD_MS } from '@mirune/shared/domain';
import type { RevisionWarning } from '@mirune/shared/mirakc-plan';

/** 保存の前の確認の警告に添える数 */
export interface WarningCounts {
  /** まだ終わっていない、チューナーで録画する予約の開始時刻（ISO 8601） */
  reservationStarts: string[];
  /** 局の番号ごとの、まだ変換していない番組の数。0本の局は入らない */
  unconverted: Record<number, number>;
}

/**
 * 警告に数を足す。全録から外す局にはまだ変換していない番組の数、予約・視聴用が0台になる警告には
 * チューナーで録画する予約の数（ほかの警告はそのまま）。画面の見積もりとサーバーが同じ関数を使う
 *
 * @param warnings 元の警告
 * @param counts 足す数
 * @returns 数を足した警告
 */
export function withWarningCounts(
  warnings: readonly RevisionWarning[],
  counts: WarningCounts,
): RevisionWarning[] {
  return warnings.map((warning) => {
    if (warning.kind === 'no_reserve_tuner') {
      return { ...warning, reservations: counts.reservationStarts.length };
    }
    if (warning.kind === 'detached') {
      return { ...warning, unconverted: counts.unconverted[warning.channelId] ?? 0 };
    }
    return warning;
  });
}

/**
 * 反映の時刻（at）のあとに始まり、予約・視聴用が0台になって録画されない予約の数。反映の時刻に重なる予約
 * （{@link DEFER_LEAD_MS}以内に始まる、または録画中）は、反映が録画の終わりまで延びるので録画される
 *
 * @param starts 予約の開始時刻（ISO 8601）
 * @param at 反映の時刻
 * @returns 録画されない予約の数
 */
export function reservationsStartingAfter(starts: readonly string[], at: Date): number {
  const from = at.getTime() + DEFER_LEAD_MS;
  return starts.filter((start) => Date.parse(start) > from).length;
}
