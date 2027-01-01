/**
 * プレイリストを映像に入れる処理（DOMの映像にだけ触る薄い部分）。
 *
 *  - Safariのそのままの再生（native）：マスターのプレイリストを`src`に入れる。iOS 27.2.1は、マスター（CODECS）
 *    なしのメディアのプレイリストから直接読むと、映像と音声を一緒に入れた断片を取り込まない。位置合わせは
 *    `loadedmetadata`のあとでないと効かない（Safariは`src`を入れる前の`currentTime`を捨てる）
 *  - hls.js：メディアのプレイリストを読ませる
 *
 * @see docs/design/playback.md §6
 * @module
 */

/** 映像に必要な分だけ（試験で偽物を渡せるように）。`HTMLVideoElement`の一部 */
export interface NativeVideo {
  src: string;
  currentTime: number;
  addEventListener(type: 'loadedmetadata', listener: () => void, options: { once: true }): void;
  play(): Promise<void>;
}

/**
 * メタデータが読めたら、位置へ合わせる（1度だけ）
 *
 * @param video 映像
 * @param offsetSec 合わせる位置（秒）
 */
function alignOnMetadata(video: NativeVideo, offsetSec: number): void {
  video.addEventListener(
    'loadedmetadata',
    () => {
      video.currentTime = offsetSec;
    },
    { once: true },
  );
}

/**
 * Safariのそのままの再生で始める。`src`にマスターを入れ、続きからなら（0秒より先）メタデータのあとで位置を合わせる
 *
 * @param video 映像
 * @param masterUrl マスターのプレイリストのURL
 * @param startOffsetSec 始める位置（秒）。0なら合わせない
 */
export function attachNative(video: NativeVideo, masterUrl: string, startOffsetSec: number): void {
  video.src = masterUrl;
  if (startOffsetSec > 0) alignOnMetadata(video, startOffsetSec);
}

/**
 * Safariのそのままの再生で、端で`ended`になったあとに同じプレイリストを読み直し、位置へ戻す。`play()`や
 * `currentTime`の入れ直しでは位置が進まない（iOS 18.6）。位置合わせは`src`を入れる前に登録する
 *
 * @param video 映像
 * @param url 読み直すプレイリストのURL
 * @param offsetSec 戻す位置（秒）
 * @param autoplay 読み直したあとに再生を始めるか
 */
export function reloadNative(
  video: NativeVideo,
  url: string,
  offsetSec: number,
  autoplay: boolean,
): void {
  alignOnMetadata(video, offsetSec);
  video.src = url;
  if (autoplay) void video.play().catch(() => undefined);
}

/**
 * hls.jsの設定。プレイリストが読めたら映像の準備を待たずに最初の断片を読み始める。先読みは12秒まで
 * （既定は30秒。放送画質は1080pで約8Mbpsあり、遠い経路では先読みの断片が帯域を使い切って、解像度の切り替えなどの
 * 次の要求の応答が待たされる）
 *
 * @param startOffsetSec 始める位置（秒）
 * @param debug hls.jsのデバッグのログを出すか
 * @returns hls.jsの設定
 */
export function hlsConfig(startOffsetSec: number, debug: boolean) {
  return {
    startPosition: startOffsetSec,
    startFragPrefetch: true,
    maxBufferLength: 12,
    maxMaxBufferLength: 20,
    // 見終わった分は1分だけ残す（既定は無制限で、長い再生ではブラウザのメモリの上限まで溜まる）
    backBufferLength: 60,
    debug,
  };
}
