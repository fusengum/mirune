/**
 * シークバーの録画がない区間と録画の境目の描き方。副作用なし。
 * 区間は、バーの線（背景・見られる範囲・読み込み済み・再生した範囲）をその区間だけ消し、細い点線を引く。
 * 消すのはmask-image（CMの区間の切れ目と同じ仕組み。lib/player-cm.tsのcmBarLayout）。
 *
 * @see docs/design/split-recordings.md §4.1
 * @module
 */
import type { CSSProperties } from 'react';
import { gapClock, gapTooltip } from './watch-messages';
import type { WatchTimeline } from './watch-timeline';

/** 区間をバーに描く幅の下限（px。2時間の番組の30秒でも見える） */
export const GAP_MIN_PX = 6;

/** バーに描く録画がない区間1つ */
export interface BarGap {
  /** 区間の頭（タイムラインの秒） */
  startSec: number;
  /** 区間の終わり（タイムラインの秒） */
  endSec: number;
  /** 左端。バーの全長に対する百分率 */
  left: number;
  /** 幅。バーの全長に対する百分率 */
  width: number;
  /** 吹き出しとaria-valuetextの文（「録画がない区間（21:14〜21:16）」） */
  label: string;
}

/** バーに描く録画がない区間と、マスク */
export interface TimelineBarLayout {
  /** 録画がない区間 */
  gaps: BarGap[];
  /** 区間の消去と境目の切れ目のマスク（linear-gradient）。何もなければnull */
  mask: string | null;
}

/**
 * 比率を百分率にする（小数第3位まで）
 *
 * @param value 比率（0〜1）
 * @returns 百分率
 */
const pct = (value: number): number => Math.round(value * 100_000) / 1000;

/**
 * 区間と境目（2つの録画が接している箇所。2秒未満の空きと重なりを除いてつないだものを含む）のマスクを作る
 *
 * @param timeline 線
 * @param programStart 番組の開始時刻
 * @returns バーに描く区間とマスク
 */
export function timelineBarLayout(timeline: WatchTimeline, programStart: Date): TimelineBarLayout {
  const total = timeline.totalSec;
  if (!(total > 0)) return { gaps: [], mask: null };
  const ratio = (sec: number) => Math.min(1, Math.max(0, sec / total));
  const gaps: BarGap[] = timeline.gaps.map((gap) => ({
    startSec: gap.startSec,
    endSec: gap.endSec,
    left: pct(ratio(gap.startSec)),
    width: pct(ratio(gap.endSec) - ratio(gap.startSec)),
    label: gapTooltip(gap, gapClock(gap, programStart, timeline.offsetMs)),
  }));

  const cuts: { at: number; stops: string[] }[] = [];
  for (const gap of gaps) {
    const from = `${gap.left}%`;
    // 幅が下限に満たなければ下限の幅で消す
    const to = `max(${pct(ratio(gap.endSec))}%, calc(${from} + ${GAP_MIN_PX}px * var(--ui-scale)))`;
    cuts.push({
      at: gap.startSec,
      stops: [`#000 ${from}`, `transparent ${from} ${to}`, `#000 ${to}`],
    });
  }
  timeline.parts.forEach((part, index) => {
    const prev = timeline.parts[index - 1];
    if (prev === undefined || part.startSec !== prev.startSec + prev.durationSec) return;
    const at = `${pct(ratio(part.startSec))}%`;
    cuts.push({
      at: part.startSec,
      stops: [
        `#000 calc(${at} - var(--cm-gap) / 2)`,
        `transparent calc(${at} - var(--cm-gap) / 2) calc(${at} + var(--cm-gap) / 2)`,
        `#000 calc(${at} + var(--cm-gap) / 2)`,
      ],
    });
  });
  if (cuts.length === 0) return { gaps, mask: null };
  const stops = cuts.sort((a, b) => a.at - b.at).flatMap((cut) => cut.stops);
  return { gaps, mask: `linear-gradient(to right, ${stops.join(', ')})` };
}

/**
 * タイムラインの秒が入っている録画がない区間の番号。なければ-1（区間は [頭, 終わり)）
 *
 * @param gaps 録画がない区間
 * @param sec タイムラインの秒
 * @returns 区間の番号。なければ-1
 */
export function gapIndexAt(
  gaps: readonly { startSec: number; endSec: number }[],
  sec: number,
): number {
  return gaps.findIndex((gap) => sec >= gap.startSec && sec < gap.endSec);
}

/**
 * 複数のマスクを重ねて、すべてを通る部分だけ見せるstyle。マスクがなければundefined
 *
 * @param masks マスク（なければnull）
 * @returns style。マスクがなければundefined
 */
export function barMaskStyle(masks: readonly (string | null)[]): CSSProperties | undefined {
  const list = masks.filter((mask): mask is string => mask !== null);
  if (list.length === 0) return undefined;
  const value = list.join(', ');
  return {
    maskImage: value,
    WebkitMaskImage: value,
    maskComposite: 'intersect',
    WebkitMaskComposite: 'source-in',
  };
}
