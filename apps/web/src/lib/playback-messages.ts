/**
 * 再生の失敗の文言と、再生画面の案内の文言。
 *
 * APIの`error`のコードと画面の文言の対応はここ1か所に置く。
 *
 * @see docs/design/playback.md
 * @module
 */

/** 再生のAPIが返す`error`のコード */
export const playbackErrorCodes = [
  'not_found',
  'too_many_sessions',
  'unavailable',
  'bad_request',
  'transcode_busy',
  'source_unavailable',
  'ring_unreadable',
] as const;
/** 再生のAPIが返す`error`のコードの型 */
export type PlaybackErrorCode = (typeof playbackErrorCodes)[number];

/** 再生のAPIの`error`のコードごとの、画面に出す文言 */
export const playbackMessages: Record<PlaybackErrorCode, string> = {
  not_found: 'この番組の映像が見つかりませんでした。',
  too_many_sessions:
    '同時に再生できる数の上限に達しています。ほかの端末の再生を停止してから、もう一度お試しください。',
  unavailable: '再生の準備ができませんでした。しばらくしてから、もう一度お試しください。',
  bad_request: '再生の要求が正しくありません。ページを再読み込みしてください。',
  transcode_busy:
    'ほかの再生が映像の変換を使用しているため、この解像度では再生できません。別の解像度を選択するか、ほかの再生を停止してください。',
  source_unavailable: 'このDR（放送画質）の録画は、すでに利用できなくなっています。',
  ring_unreadable:
    '全録を解除した局のDR（放送画質）は、録画サーバーとは別のマシンでは再生できません。',
};

/** 放送画質が利用できなくなったとき、変換済みの映像に切り替えて続けると伝える */
export const BROADCAST_FALLBACK_NOTICE =
  'DR（放送画質）の録画が利用できなくなったため、変換済みの映像で再生します。';

/**
 * 秒を「1分20秒」「45秒」の形にする。
 *
 * @param sec 秒数。負の値は0、小数は四捨五入する
 * @returns 表示の文字列
 */
export function formatSpan(sec: number): string {
  const whole = Math.max(0, Math.round(sec));
  const minutes = Math.floor(whole / 60);
  const seconds = whole % 60;
  if (minutes === 0) return `${seconds}秒`;
  return seconds === 0 ? `${minutes}分` : `${minutes}分${seconds}秒`;
}

/** 生放送との差がこの秒数より小さければ、ほぼ生放送とみなす */
export const NEAR_LIVE_SEC = 10;

/**
 * 録画中の番組を再生するときの案内。再生できるのは、生放送の少し前まで（記録の読み取りが追いつく範囲）。
 *
 * @param delaySec 読める範囲の先が生放送より何秒前か。録画中でなければnullを渡して、案内を出さない
 * @returns 案内の文。録画中でなければnull
 */
export function describeLiveDelay(delaySec: number | null): string | null {
  if (delaySec === null) return null;
  return delaySec < NEAR_LIVE_SEC
    ? '放送中の番組です。ほぼ生放送の時点まで再生できます。'
    : `放送中の番組です。生放送の約${formatSpan(delaySec)}前まで再生できます。`;
}

/**
 * 再生のAPIの`error`のコードを、画面に出す文言にする。
 *
 * @param code APIの応答の`error`の値
 * @returns 文言。未知のコードや文字列でない値は`unavailable`の文言
 */
export const messageFor = (code: unknown): string =>
  typeof code === 'string' && code in playbackMessages
    ? playbackMessages[code as PlaybackErrorCode]
    : playbackMessages.unavailable;
