/**
 * 断片・プレイリストの要求のたびに、再生セッションが続いていることをstreamerへ間引いて伝える。
 *
 * メモリ上の最終送信時刻だけを持つ。streamerのHTTP APIを呼ぶ。
 *
 * @module
 */
import { getEnv } from './env';
import { touchStreamerSession } from './streamer';

/** 同じセッションのシグナルをstreamerに送る間隔（ミリ秒） */
const INTERVAL_MS = 5_000;
const last = new Map<string, number>();

/**
 * 断片・プレイリストの要求のたびに「まだ見ている」をstreamerに伝える（間引いて、待たない）。
 * 画面からの定期のシグナルとは別に、再生が続いている限り放置のタイマーが進まないようにする。
 *
 * @param sessionId 再生セッションのID
 * @param now 現在時刻（ミリ秒。テストで差し替える）
 */
export function touchSessionThrottled(sessionId: string, now: number = Date.now()): void {
  const previous = last.get(sessionId);
  if (previous !== undefined && now - previous < INTERVAL_MS) return;
  if (last.size > 100) {
    for (const [id, at] of last) if (now - at > 10 * 60_000) last.delete(id);
  }
  last.set(sessionId, now);
  touchStreamerSession(getEnv().MIRUNE_STREAMER_URL, sessionId).catch(() => undefined);
}
