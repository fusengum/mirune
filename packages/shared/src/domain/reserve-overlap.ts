/**
 * 予約・視聴用（mirakc B）の設定の反映が、Miruneの予約録画と重なるかの判定。
 *
 * workerのcoordinatorが反映を延ばす条件（`apps/worker/.../mirakc-config.ts`）と、設定画面の保存時の確認の文が
 * 同じ判定を使う。副作用はない。
 *
 * @see docs/design/reservation.md §6.3
 * @module
 */
import { formatReservationStart } from './reservation-state';

/** 開始までがこの時間以内の予約録画があれば、予約・視聴用の反映を延ばす（録画の準備の途中で再起動しない） */
export const DEFER_LEAD_MS = 15 * 60_000;

/** 反映を延ばす予約の状態（まだ録画が始まっていないもの）。録画中（recording）は別に数える */
export const DEFER_BUSY_STATUSES = ['pending', 'waiting_epg', 'scheduled', 'rescheduling'] as const;

/** 画面へ渡す、Bで録る予約の時間（JSONで運ぶので時刻は文字列） */
export interface ReserveWindow {
  /** 録画の開始時刻（ISO 8601） */
  startAt: string;
  /** 録画の終了時刻（ISO 8601） */
  endAt: string;
  /** 今、録画中（recording） */
  recording: boolean;
}

/** 反映と重なる予約のうち、最初のもの */
export interface ReserveOverlap {
  /** 重なる予約の開始時刻 */
  startAt: Date;
  /** 反映の時点で録画中 */
  recording: boolean;
}

/**
 * 反映の時刻（at）に重なる最初の予約。atが今（now）なら録画中の予約も数え、先の時刻なら時間だけで決める
 * （開始が{@link DEFER_LEAD_MS}以内、または始まっていて終わっていない）
 *
 * @param windows Bで録る予約の時間
 * @param at 反映の時刻
 * @param now 現在時刻
 * @returns 重なる予約のうち開始が最も早いもの。重なる予約がなければnull
 */
export function findReserveOverlap(
  windows: readonly ReserveWindow[],
  at: Date,
  now: Date,
): ReserveOverlap | null {
  const t = at.getTime();
  const hits = windows
    .map((w) => ({
      startAt: new Date(w.startAt),
      endAt: new Date(w.endAt),
      recording: w.recording && t <= now.getTime(),
    }))
    .filter(
      (w) => w.recording || (w.startAt.getTime() <= t + DEFER_LEAD_MS && w.endAt.getTime() > t),
    )
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
  const first = hits[0];
  if (first === undefined) return null;
  // 「録画中」は今の反映のときだけ。先の時刻（メンテナンス時刻）は、録画中でも「重なる」と書く（未来に「録画中」は読みにくい）
  const isNow = t <= now.getTime();
  return {
    startAt: first.startAt,
    recording: isNow && (first.recording || first.startAt.getTime() <= t),
  };
}

/**
 * 確認の文を作る。録画中なら録画中と分かる文にする。
 *
 * @param overlap {@link findReserveOverlap}が返した、重なる予約
 * @returns 確認の文
 */
export function reserveOverlapText(overlap: ReserveOverlap): string {
  return overlap.recording
    ? `${formatReservationStart(overlap.startAt)}からの予約録画を録画中のため、録画が終わってから反映します。`
    : `${formatReservationStart(overlap.startAt)}からの予約録画と重なるため、録画が終わってから反映します。`;
}
