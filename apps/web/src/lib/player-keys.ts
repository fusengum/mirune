/**
 * プレーヤーのキーボード操作の取り決め（副作用なし）。割り当てはYouTubeと同じ：
 * ← → で5秒、J Lで10秒、SpaceとKで再生・一時停止、↑ ↓ で音量、Mで消音、Fで全画面、Cで字幕。
 * 押したキーを「何をするか」にする部分と、プレーヤーがキーを受け取ってよいか（入力欄やメニューの中では奪わない）の
 * 判定だけをここに置き、DOMの読み取りと実行は components/Player.tsx と components/player/key-target.ts が行う。
 *
 * @see docs/design/playback.md §6.5
 * @module
 */

/** 矢印キーで動く秒数 */
export const KEY_SEEK_SEC = 5;
/** J・Lで動く秒数 */
export const KEY_SEEK_LONG_SEC = 10;
/** ↑ ↓ で変わる音量の幅（0〜1） */
export const KEY_VOLUME_STEP = 0.05;

/** キーの操作。移動（秒）、再生・一時停止、音量、消音、全画面、字幕 */
export type PlayerKeyAction =
  | { kind: 'seek'; deltaSec: number }
  | { kind: 'togglePlay' }
  | { kind: 'volume'; delta: number }
  | { kind: 'toggleMute' }
  | { kind: 'toggleFullscreen' }
  | { kind: 'toggleCaptions' };

/**
 * 押したキーの割り当て。割り当てのないキーはnull
 *
 * @param key `KeyboardEvent.key`
 * @returns 操作。割り当てのないキーはnull
 */
export function actionForKey(key: string): PlayerKeyAction | null {
  switch (key) {
    case 'ArrowLeft':
      return { kind: 'seek', deltaSec: -KEY_SEEK_SEC };
    case 'ArrowRight':
      return { kind: 'seek', deltaSec: KEY_SEEK_SEC };
    case 'j':
    case 'J':
      return { kind: 'seek', deltaSec: -KEY_SEEK_LONG_SEC };
    case 'l':
    case 'L':
      return { kind: 'seek', deltaSec: KEY_SEEK_LONG_SEC };
    case ' ':
    case 'k':
    case 'K':
      return { kind: 'togglePlay' };
    case 'ArrowUp':
      return { kind: 'volume', delta: KEY_VOLUME_STEP };
    case 'ArrowDown':
      return { kind: 'volume', delta: -KEY_VOLUME_STEP };
    case 'm':
    case 'M':
      return { kind: 'toggleMute' };
    case 'f':
    case 'F':
      return { kind: 'toggleFullscreen' };
    case 'c':
    case 'C':
      return { kind: 'toggleCaptions' };
    default:
      return null;
  }
}

/**
 * キーを受けた要素の種類。
 *  - page：何にもフォーカスがない（body）
 *  - player：プレーヤーの中の、ボタンでも入力でもない部分（映像の面など）
 *  - button：プレーヤーの中のボタン・リンク（Spaceは押した要素の動きに任せる）
 *  - seekbar：シークバー（矢印は自前で扱う）
 *  - volume：音量のつまみ（矢印はつまみの動きに任せる）
 *  - editable：文字を入力する欄（検索、選択ボックスなど）
 *  - popup：メニュー、ダイアログの中（矢印はその中の移動に使う）
 *  - outside：プレーヤーの外の要素（番組のカードのボタンなど）
 */
export type KeyTargetKind =
  'page' | 'player' | 'button' | 'seekbar' | 'volume' | 'editable' | 'popup' | 'outside';

/** キーを受けた要素の読み取り結果（DOMに依存しない形。key-target.tsが作る） */
export interface KeyTargetInfo {
  /** 大文字のタグ名（`BUTTON`） */
  tag: string;
  /** inputのtype（なければnull） */
  type: string | null;
  /** contenteditable */
  editable: boolean;
  /** メニュー・ダイアログ・リストボックスの中 */
  inPopup: boolean;
  /** プレーヤーの中 */
  inPlayer: boolean;
  /** 音量のつまみ */
  isVolume: boolean;
}

/** 文字を入れるinputのtype（range、checkbox、buttonなどは入力欄ではない） */
const TEXT_INPUT_TYPES = new Set([
  'text',
  'search',
  'email',
  'url',
  'tel',
  'password',
  'number',
  'date',
  'datetime-local',
  'month',
  'time',
  'week',
]);

/**
 * 要素の種類を決める。infoがnull（フォーカスがない）ならpage
 *
 * @param info キーを受けた要素の読み取り結果
 * @returns 要素の種類
 */
export function classifyKeyTarget(info: KeyTargetInfo | null): KeyTargetKind {
  if (info === null || info.tag === 'BODY' || info.tag === 'HTML') return 'page';
  if (
    info.editable ||
    info.tag === 'TEXTAREA' ||
    info.tag === 'SELECT' ||
    (info.tag === 'INPUT' && (info.type === null || TEXT_INPUT_TYPES.has(info.type)))
  ) {
    return 'editable';
  }
  if (info.inPopup) return 'popup';
  if (!info.inPlayer) return 'outside';
  if (info.tag === 'INPUT' && info.type === 'range') return info.isVolume ? 'volume' : 'seekbar';
  if (info.tag === 'BUTTON' || info.tag === 'A' || info.tag === 'SUMMARY') return 'button';
  return 'player';
}

/** {@link decideKey}の入力 */
export interface KeyInput {
  /** `KeyboardEvent.key` */
  key: string;
  /** Ctrlキーが押されているか */
  ctrlKey: boolean;
  /** Altキーが押されているか */
  altKey: boolean;
  /** Metaキー（Command・Windowsキー）が押されているか */
  metaKey: boolean;
  /** 変換中の入力（日本語入力の確定のキーなど） */
  composing: boolean;
  /** キーを受けた要素の種類 */
  target: KeyTargetKind;
  /** データ放送を開いている（矢印はデータ放送のものなので奪わない） */
  dataBroadcastOpen: boolean;
}

/**
 * プレーヤーが受け取るキーなら、その操作。受け取らない（ほかの要素やブラウザに任せる）ならnull
 *
 * @param input 押したキーと、キーを受けた要素の状況
 * @returns 操作。受け取らないときはnull
 */
export function decideKey(input: KeyInput): PlayerKeyAction | null {
  if (input.ctrlKey || input.altKey || input.metaKey || input.composing) return null;
  // 入力欄・メニュー・ダイアログ・プレーヤーの外では奪わない
  if (input.target === 'editable' || input.target === 'popup' || input.target === 'outside') {
    return null;
  }
  const action = actionForKey(input.key);
  if (action === null) return null;
  const isArrow = input.key.startsWith('Arrow');
  // データ放送を開いている間、矢印はBMLのカーソル移動に使う
  if (input.dataBroadcastOpen && isArrow) return null;
  // 音量のつまみの上では、矢印はつまみ自身が動かす
  if (input.target === 'volume' && isArrow) return null;
  // ボタン・リンクの上のSpaceは、その要素を押す動き
  if (input.target === 'button' && input.key === ' ') return null;
  return action;
}

/**
 * 音量キーのあとの音量（0〜1、小数2桁）。消音中は0からの増減（音量のつまみの表示と同じ）
 *
 * @param volume いまの音量（0〜1）
 * @param muted 消音中か
 * @param delta 音量の増減
 * @returns 新しい音量
 */
export function nextVolume(volume: number, muted: boolean, delta: number): number {
  const base = muted ? 0 : volume;
  const next = Math.min(1, Math.max(0, base + delta));
  return Math.round(next * 100) / 100;
}

/* ---------- 押したときの短い表示 ---------- */

/** 表示を出す場所：左・右は押した向きの側、真ん中は再生・音量など */
export type KeyFlashSide = 'left' | 'right' | 'center';

/** 押したときに出す短い表示 */
export interface KeyFlash {
  /** 表示を出す場所 */
  side: KeyFlashSide;
  /** 表示する文字 */
  text: string;
}

/**
 * 移動の表示の文字。`+5秒`、`−10秒`（マイナスはU+2212）
 *
 * @param sec 移動した秒数（負は戻る）
 * @returns 表示する文字
 * @example
 * seekFlashText(-10); // '−10秒'
 */
export function seekFlashText(sec: number): string {
  const whole = Math.round(sec);
  return `${whole < 0 ? '−' : '+'}${Math.abs(whole)}秒`;
}

/**
 * 連続して押した移動の合計。同じ向きで、前の押下からchainMs以内なら足し、そうでなければ今回の分のみ
 *
 * @param previous 前の合計と、押した時刻（ミリ秒）。なければnull
 * @param deltaSec 今回の移動（秒）
 * @param now いまの時刻（ミリ秒）
 * @param chainMs 連続とみなす間隔（ミリ秒）
 * @returns 新しい合計と、押した時刻
 */
export function accumulateSeek(
  previous: { sec: number; at: number } | null,
  deltaSec: number,
  now: number,
  chainMs: number,
): { sec: number; at: number } {
  if (
    previous !== null &&
    now - previous.at <= chainMs &&
    Math.sign(previous.sec) === Math.sign(deltaSec)
  ) {
    return { sec: previous.sec + deltaSec, at: now };
  }
  return { sec: deltaSec, at: now };
}

/**
 * 音量の表示の文字
 *
 * @param volume 音量（0〜1）
 * @returns 表示する文字
 */
export const volumeFlashText = (volume: number): string => `音量${Math.round(volume * 100)}%`;
