/**
 * 再生のしかたの選び方。Safari（iPhone・iPad・Mac）はそのまま読ませ（ネイティブ）、
 * Chromeなど ほかのブラウザはhls.jsで再生する。新しいChromeはHLSを読めると答えることがあるが、
 * HEVCのfMP4まで安定して読めるとは限らないので、Appleの端末だけネイティブにする。
 *
 * @see docs/design/playback.md §6
 * @module
 */

/** 再生のしかた。ブラウザが直接読む（`native`）、hls.js、再生できない */
export type PlayerEngine = 'native' | 'hls.js' | 'unsupported';

/** 再生のしかたを選ぶための、ブラウザへの問い合わせの結果 */
export interface EngineProbe {
  /** `navigator.userAgent` */
  userAgent: string;
  /** `navigator.maxTouchPoints` */
  maxTouchPoints: number;
  /** `video.canPlayType('application/vnd.apple.mpegurl') !== ''` */
  nativeHls: boolean;
  /** `Hls.isSupported()` */
  hlsJs: boolean;
}

/**
 * Safari系か（iPhone・iPad、iPadOSのMac偽装、MacのSafari。Chrome・Edge・Androidは含めない）
 *
 * @param probe ブラウザへの問い合わせの結果
 * @returns Safari系のときはtrue
 */
export function isAppleBrowser({ userAgent, maxTouchPoints }: EngineProbe): boolean {
  if (/iPhone|iPad|iPod/.test(userAgent)) return true;
  // iPadOSはMacを名乗る。Macを名乗ってタッチがあればiPad
  if (userAgent.includes('Macintosh') && maxTouchPoints > 1) return true;
  return (
    userAgent.includes('Safari/') && !/Chrome|Chromium|CriOS|FxiOS|Edg|OPR|Android/.test(userAgent)
  );
}

/**
 * 再生のしかたを選ぶ
 *
 * @param probe ブラウザへの問い合わせの結果
 * @returns 再生のしかた
 */
export function chooseEngine(probe: EngineProbe): PlayerEngine {
  if (probe.nativeHls && isAppleBrowser(probe)) return 'native';
  if (probe.hlsJs) return 'hls.js';
  return probe.nativeHls ? 'native' : 'unsupported';
}
