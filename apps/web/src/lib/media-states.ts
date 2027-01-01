/**
 * 番組の実体（`program_media`）の状態の分類。残す処理（`keeps`）と番組表が同じ分け方を使う。
 *
 * @module
 */

import { PLAYABLE_BROADCAST_STATUSES } from '@mirune/shared/domain';

/** まだ消えていない変換版：変換の途中か、変換済み */
export const LIVE_CONVERTED = ['queued', 'extracting', 'encoding', 'verifying', 'ready'] as const;
/** 変換の途中（切り出し・変換・検証） */
export const CONVERTING = ['extracting', 'encoding', 'verifying'] as const;
/**
 * まだ残っているDR（放送画質）：録画中、残っている、残した番組のコピー済み、全録から外した局のリングに残っている、
 * 予約で録ったDR（`recorded`）
 *
 * @see docs/design/reservation.md §3.3
 */
export const LIVE_BROADCAST = [
  'recording',
  'recording_file',
  'available',
  'copied',
  'detached',
  'recorded',
] as const;

/**
 * 録画中のDR（放送画質）か判定する：全録の録画中（`recording`）と、録画中の予約のファイル（`recording_file`）。
 *
 * 画面では同じ「録画中」。全録の記録として扱う所（残すときのコピー元、全録の状態など）には含めない。
 *
 * @see docs/design/reservation.md §16
 * @param status 実体の状態
 * @returns 録画中ならtrue
 */
export const isRecordingBroadcast = (status: string): boolean =>
  status === 'recording' || status === 'recording_file';

/** archiveにファイルがあるDR（放送画質）の状態（残した番組のコピーと、予約で録ったDR）。再生はどちらも同じ経路 */
export const STORED_BROADCAST = ['copied', 'recorded'] as const;
/**
 * archiveにファイルがあるDR（放送画質）か判定する。
 *
 * @param status 実体の状態
 * @returns archiveにファイルがあればtrue
 */
export const isStoredBroadcast = (status: string): boolean => has(STORED_BROADCAST, status);

/**
 * 予約で録ったDR（放送画質）か判定する（「予約」のマーカー）。
 *
 * @param origin 実体の由来
 * @returns 予約で録ったものならtrue
 */
export const isReservedOrigin = (origin: string | null | undefined): boolean =>
  origin === 'reservation' || origin === 'edcb';

/**
 * 状態が一覧に含まれるか判定する。
 *
 * @param list 状態の一覧
 * @param status 実体の状態
 * @returns 含まれればtrue
 */
const has = (list: readonly string[], status: string): boolean => list.includes(status);

/**
 * まだ消えていない変換版か判定する。
 *
 * @param status 実体の状態
 * @returns 変換の途中か変換済みならtrue
 */
export const isLiveConverted = (status: string): boolean => has(LIVE_CONVERTED, status);
/**
 * 変換の途中か判定する。
 *
 * @param status 実体の状態
 * @returns 切り出し・変換・検証のどれかならtrue
 */
export const isConverting = (status: string): boolean => has(CONVERTING, status);
/**
 * まだ残っているDR（放送画質）か判定する。
 *
 * @param status 実体の状態
 * @returns まだ残っていればtrue
 */
export const isLiveBroadcast = (status: string): boolean => has(LIVE_BROADCAST, status);

/** DR（放送画質）で再生できる状態（SQLの条件と同じ並び） */
export const PLAYABLE_BROADCAST = PLAYABLE_BROADCAST_STATUSES;
/**
 * DR（放送画質）で再生できる状態か判定する。
 *
 * @param status 実体の状態
 * @returns 再生できればtrue
 */
export const isPlayableBroadcast = (status: string): boolean => has(PLAYABLE_BROADCAST, status);
