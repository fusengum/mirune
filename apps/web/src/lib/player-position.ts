/**
 * 位置の保留と見守りの計算（副作用なし）。使うのは components/player/usePlaybackPosition.ts。
 * 保留の先は録画の秒。CMの判定に渡す位置は、呼ぶ側がタイムラインの秒に直す。
 *
 * @module
 */
import { type Availability, type SeekDecision, decideSeek } from './player-seek';
import { PENDING_STALL_MS } from './player-types';

/** 見られる範囲が最後に伸びた値と時刻 */
export interface GrowthMemory {
  /** 見られる範囲の先（秒） */
  availableSec: number;
  /** その値になった時刻（ミリ秒） */
  at: number;
}

/**
 * 保留中の移動を見直す。伸びていれば記録を更新し、伸びが止まって久しければ「作り終わった」とみなして
 * できた分の端へ移動する（decideSeek）。
 *
 * @param pendingSec 保留中の移動先（録画の秒）
 * @param availability 見られる範囲
 * @param growth 見られる範囲が最後に伸びた値と時刻
 * @param now いまの時刻（ミリ秒）
 * @returns 更新した伸びの記録と、移動の判定
 */
export function stepPending(
  pendingSec: number,
  availability: Availability,
  growth: GrowthMemory,
  now: number,
): { growth: GrowthMemory; decision: SeekDecision } {
  const next =
    availability.availableSec > growth.availableSec
      ? { availableSec: availability.availableSec, at: now }
      : growth;
  const stalled = now - next.at > PENDING_STALL_MS;
  return {
    growth: next,
    decision: decideSeek(pendingSec, {
      ...availability,
      complete: availability.complete ?? (stalled ? true : undefined),
    }),
  };
}

/**
 * CMの区間の頭を越えたかを見てよいか。再生が進んでいる間だけ（移動中・待っている間・止まっている間は見ない）。
 * pendingBeforeは見直しの前、pendingNowは見直しのあとの保留（見直しで移動した直後も見ない）。
 *
 * @param input 見直しの前後の保留、移動中か、一時停止か、再生位置
 * @returns 見てよいときはtrue
 */
export function shouldTickCm(input: {
  pendingBefore: number | null;
  pendingNow: number | null;
  seeking: boolean;
  paused: boolean;
  currentTime: number;
}): boolean {
  return (
    input.pendingBefore === null &&
    input.pendingNow === null &&
    !input.seeking &&
    !input.paused &&
    Number.isFinite(input.currentTime)
  );
}
