/**
 * 再生の断片・プレイリストの要求ごとの時刻（Resource Timing）の取り出し。ブラウザでのみ呼ぶ。
 *
 * @module
 */

/** 再生の断片・プレイリストの要求ごとの時刻（Resource Timing）。開始の計測のコンソール出力に添える */
export interface ResourceTiming {
  /** ファイル名 */
  file: string;
  /** 計測の開始から、要求を始めるまで（ミリ秒） */
  startMs: number;
  /** 要求から、応答の最初のバイトまで（ミリ秒） */
  waitMs: number;
  /** 計測の開始から、応答の終わりまで（ミリ秒） */
  endMs: number;
  /** 応答の最初のバイトから最後まで（ミリ秒） */
  transferMs: number;
  /** 転送した大きさ（バイト） */
  bytes: number;
  /** 本文の転送の速さ（kbps） */
  kbps: number;
  /** サーバーがServer-Timingで返した、受けてから返し始めるまでの合計（ミリ秒）。なければnull */
  serverMs: number | null;
}

/**
 * 計測の開始のあとの、再生のAPIの要求ごとの時刻を取り出す
 *
 * @param startedAt 計測の開始の時刻（`performance.now()`の値）
 * @returns 要求ごとの時刻
 */
export function resourceTimings(startedAt: number): ResourceTiming[] {
  return performance
    .getEntriesByType('resource')
    .filter((entry) => entry.name.includes('/api/playback/') && entry.startTime >= startedAt)
    .map((entry) => {
      const timing = entry as PerformanceResourceTiming;
      const transferMs = Math.max(1, Math.round(timing.responseEnd - timing.responseStart));
      const total = timing.serverTiming.find((item) => item.name === 'total');
      return {
        file: entry.name.split('/').slice(-1)[0] ?? entry.name,
        startMs: Math.round(entry.startTime - startedAt),
        waitMs: Math.round(timing.responseStart - timing.requestStart),
        endMs: Math.round(timing.responseEnd - startedAt),
        // 応答の最初のバイトから最後まで（帯域が足りないと、ここが長くなる）と、その間の速さ
        transferMs,
        bytes: timing.transferSize,
        kbps: Math.round((timing.encodedBodySize * 8) / transferMs),
        serverMs: total === undefined ? null : Math.round(total.duration),
      };
    });
}
