/**
 * 設定「マシンとチューナー」のカードリーダーの欄の見え方。
 *
 * カードリーダーの確認のタスク（check-card-reader）の様子から決める（docs/design/tuner-pc-decode.md §5.1）。
 *
 * @see docs/design/paid-channels-remote-card.md §3.5
 * @module
 */
import type { SetupTaskView } from '@mirune/shared/domain';
import { type CardReaderState, cardReaderState } from './setup-plan';

/** カードリーダーの欄の見え方 */
export interface CardReaderView {
  /**
   * カードリーダーの場所。`local`はこのマシン、`none`は使わない設定（インストーラーで「使わない」）、
   * `unknown`はまだ分からない（確認中、確認できなかった）
   */
  place: 'local' | 'none' | 'unknown';
  /** 状態。noneのときはnull */
  state: CardReaderState | null;
  /** 確認が終わった時刻（結果があるとき） */
  checkedAt: string | null;
}

/**
 * 確認のタスクから、カードリーダーの欄の見え方を決める
 *
 * @param task カードリーダーの確認のタスク。まだなければnull
 * @returns 欄の見え方
 */
export function cardReaderView(task: SetupTaskView | null): CardReaderView {
  const result = task?.result?.kind === 'check-card-reader' ? task.result : null;
  if (result === null) {
    const state = cardReaderState({ pattern: null, task, showChecking: true });
    return { place: 'unknown', state: state ?? 'failed', checkedAt: null };
  }
  const checkedAt = task?.finishedAt ?? null;
  if (!result.configured) return { place: 'none', state: null, checkedAt };
  return {
    place: 'local',
    state: cardReaderState({ pattern: null, task, showChecking: true }) ?? 'failed',
    checkedAt,
  };
}
