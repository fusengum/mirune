/**
 * 再生画面の操作部の「再生する映像」の一覧で、DRの横に添える短い文（副作用なし）。
 *
 * DR（放送画質）がいつまで再生できるかを伝える。変換済みの画質の表示は番組のカードに出すので、ここには添えない。
 *
 * @module
 */
import { formatExpiry, formatStart } from './format';
import type { WatchTimeline } from './watch-timeline';

/** DRの保存の状態。期限の文を決める材料 */
export interface BroadcastLifetime {
  /** 残した番組のコピー（copy）、全録から外した局のリング（detached）、全録中のリング（null） */
  stored: 'copy' | 'detached' | null;
  /** 全録から外した局のリングを再生できる期限 */
  availableUntil: Date | null;
  /** コピーの自動削除の期限（残すのをやめたあとに消える時期） */
  expiresAt: Date | null;
  /** 全録中のリングで、上書きされる見込みの時刻 */
  overwriteAt: Date | null;
}

/**
 * DRの横に添える期限の文
 *
 * @param lifetime DRの保存の状態
 * @param now 現在時刻
 * @returns 期限の文。分からなければ`null`
 */
export function broadcastHint(lifetime: BroadcastLifetime, now: Date): string | null {
  switch (lifetime.stored) {
    case 'copy':
      return lifetime.expiresAt === null ? null : formatExpiry(lifetime.expiresAt, false, now);
    case 'detached':
      return lifetime.availableUntil === null
        ? null
        : `${formatStart(lifetime.availableUntil)}ごろまで`;
    case null:
      if (lifetime.overwriteAt === null) return null;
      return lifetime.overwriteAt.getTime() <= now.getTime()
        ? 'まもなく上書き'
        : `${formatStart(lifetime.overwriteAt)}ごろまで`;
  }
}

/**
 * タイムラインの録画ごとのDRの期限のうち、最も早いものの文（録画が分かれた番組）。
 * 期限のある録画がなければnull
 *
 * @see docs/design/split-recordings.md §6.1
 * @param timeline 番組のタイムライン
 * @param now 現在時刻
 * @returns 期限の文。なければ`null`
 */
export function earliestBroadcastHint(timeline: WatchTimeline, now: Date): string | null {
  let earliest: { stored: 'copy' | 'detached' | null; at: Date } | null = null;
  for (const part of timeline.parts) {
    const variant = part.broadcast;
    if (variant?.expiresAt == null) continue;
    if (earliest === null || variant.expiresAt < earliest.at) {
      earliest = { stored: variant.stored, at: variant.expiresAt };
    }
  }
  if (earliest === null) return null;
  return broadcastHint(
    {
      stored: earliest.stored,
      availableUntil: earliest.stored === 'detached' ? earliest.at : null,
      expiresAt: earliest.stored === 'copy' ? earliest.at : null,
      overwriteAt: earliest.stored === null ? earliest.at : null,
    },
    now,
  );
}
