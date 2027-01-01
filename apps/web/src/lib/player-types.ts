/**
 * 再生画面（components/Player.tsx）が使う型・定数・利用者向けの文。副作用なし。
 * 位置は、画面に出すものも受け渡すものも「タイムラインの秒」（lib/watch-timeline.ts）。セッションと続きの保存だけは録画の秒。
 *
 * @see docs/design/playback.md §6
 * @module
 */
import type { Resolution } from '@mirune/shared/domain';
import type { AudioSelection } from '@mirune/shared/playback';
import type { TimeRange } from './player-seek';

/** 再生する映像。DR（放送画質）か変換済みか */
export type Variant = 'broadcast' | 'converted';

/** 再生を始めるときの指定 */
export interface BeginOptions {
  /** 再生する映像 */
  variant: Variant;
  /** 解像度。既定のときはnull */
  resolution: Resolution | null;
  /** 始める位置（タイムラインの秒。録画と録画の秒は線から決める） */
  startSec: number;
  /** 始め直し（プレーヤーの表示を残す）か、最初の再生か */
  restart: boolean;
  /** 始まったときに出す案内 */
  notice?: string;
  /** 始め直しのあと、再生を続けるか */
  autoplay?: boolean;
  /** 送る音声。なければいまの選択のまま */
  audio?: AudioSelection;
  /** 始まったあとに3秒出す案内（録画がない区間をとばした、など）。映像の種類が変わるときは、その案内を優先する */
  afterNotice?: string;
  /** 音声のフィルターを作り直さない（音声の形式の変化で止まった位置からの作り直し）。なければ作り直す */
  keepAudioFilters?: boolean;
}

/** 再生中のセッションの状態（サーバーの値）。録画中の番組では伸びていく */
export interface Live {
  /** セッションのID */
  sessionId: string;
  /** 録画中の番組か */
  recording: boolean;
  /** 元の記録から読める範囲の先（秒）。録画が終わっていればnull */
  readableSec: number | null;
  /** 生放送からの遅れ（秒）。分からなければnull */
  delaySec: number | null;
  /** この番組に字幕・データ放送があるか（サーバーがPMTを見て答える） */
  captions: boolean;
  /** データ放送があるか */
  dataBroadcast: boolean;
  /** 音声の数（2以上なら副音声を選べる） */
  audioCount: number;
  /**
   * 映像のcurrentTimeが、断片の時刻（字幕のPTS、データ放送の時刻）より何秒遅れているか。Safariのそのままの再生で、
   * 映像が音声より遅れて始まるセッションのみ0でない
   */
  mediaShiftSec?: number;
}

/** プレーヤーの状態 */
export type State =
  | { kind: 'idle'; notice?: string }
  /** 最後まで再生した（「もう一度見る」で始めから） */
  | { kind: 'ended' }
  | { kind: 'starting' }
  | { kind: 'playing' }
  | { kind: 'error'; message: string };

/** 再生の進み具合 */
export interface Progress {
  /** 再生位置（録画の秒） */
  positionSec: number;
  /** 見られる範囲の先（録画の秒） */
  availableSec: number;
  /** 読み込み済みの範囲（録画の秒） */
  buffered: TimeRange[];
  /** 一時停止しているか */
  paused: boolean;
  /** 消音しているか */
  muted: boolean;
  /** 音量（0〜1） */
  volume: number;
  /** 読み込みが追いつかず、止まっている */
  stalled: boolean;
}

/** 再生を始める前の進み具合 */
export const initialProgress: Progress = {
  positionSec: 0,
  availableSec: 0,
  buffered: [],
  paused: true,
  muted: false,
  volume: 1,
  stalled: false,
};

/** 旧式の全画面の関数（iPhoneのSafari）を持つ映像の要素 */
export interface VideoWithLegacyFullscreen extends HTMLVideoElement {
  /** 全画面にする（iPhoneのSafari） */
  webkitEnterFullscreen?: () => void;
}

/** 映像・音声の失敗で続けられないときの案内 */
export const PLAYBACK_FAILED_MESSAGE = '再生を継続できませんでした。もう一度再生してください。';
/** 失敗した位置を避けて、少し先から始め直すときの案内 */
export const NUDGE_NOTICE = 'この位置を再生できなかったため、少し先から再生します。';
/** 音声の形式の変化で断片が止まり、その位置から作り直すときの案内 */
export const AUDIO_RESTART_NOTICE = 'この位置から再生を再開します。';
/** 頼んだ副音声が、始めた位置にはなかった（番組の途中から現れる解説放送など）ときの案内 */
export const AUDIO_FALLBACK_NOTICE = 'この位置には副音声がないため、主音声で再生します。';

/** 録画の境目の案内を出しておく長さ */
export const BOUNDARY_NOTICE_MS = 3_000;
/** 音声の案内を出しておく長さ */
export const AUDIO_NOTICE_MS = 8_000;
/** 「まだ見ている」というシグナルを送る間隔。サーバー側の放置のタイマー（既定60秒）より十分短くする */
export const HEARTBEAT_MS = 15_000;
/** 一時停止がこの長さ続いたら、同時に見られる数を空けるために再生を止める */
export const LONG_PAUSE_MS = 15 * 60_000;
/** 操作がなくなってから操作部を隠すまで */
export const HIDE_CONTROLS_MS = 3_000;
/** 録画中の番組の、読める範囲と遅れを取り直す間隔 */
export const LIVE_POLL_MS = 5_000;
/** 保留中の移動の見直しの間隔 */
export const PENDING_POLL_MS = 500;
/** 見られる範囲がこの間伸びなければ、作り終わったものとみなして、できた分の端へ移動する */
export const PENDING_STALL_MS = 20_000;
/** 映像の失敗からの立て直しを、この間に2度は試みない */
export const RECOVER_WINDOW_MS = 30_000;
/** 再生中、続きの位置を保存する間隔 */
export const SAVE_POSITION_MS = 10_000;
/** 直前に保存した位置から、この秒数も動いていなければ保存しない */
export const SAVE_MIN_MOVE_SEC = 2;
