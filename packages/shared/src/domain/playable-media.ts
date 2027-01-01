/**
 * DR（放送画質）で再生できる実体の状態の一覧。
 *
 * @module
 */
/**
 * DR（放送画質）で再生できる実体の状態：録画中（全録と予約のファイル）、残っている（上書き前）、
 * 残した番組のコピー済み、全録から外した局のリングに残っている、予約で録ったDR
 */
export const PLAYABLE_BROADCAST_STATUSES = [
  'recording',
  'recording_file',
  'available',
  'copied',
  'detached',
  'recorded',
] as const;
