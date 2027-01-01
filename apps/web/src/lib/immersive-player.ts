/**
 * イマーシブの再生画面の出し分けの判断。副作用なし。
 *
 * @see docs/design/immersive-mode.md §19
 * @module
 */

/** 次の回のラベルを出し始める、終わりまでの秒数（カウントダウンは最後まで再生してから） */
export const NEXT_PREVIEW_SEC = 30;

/**
 * 終わりの30秒前に入ったかを判定する。30秒以下の番組では出さない
 *
 * @param positionSec 再生位置（秒）
 * @param totalSec 番組の長さ（秒）
 * @returns 終わりまで`NEXT_PREVIEW_SEC`以内ならtrue
 */
export function isNearEnd(positionSec: number, totalSec: number): boolean {
  return totalSec > NEXT_PREVIEW_SEC && positionSec >= totalSec - NEXT_PREVIEW_SEC;
}

/**
 * 下の列の「その他」のボタンの文字（例「DR・1080p」）を作る
 *
 * @param source 映像の名前
 * @param resolution 解像度。選べない番組はnull
 * @returns ボタンの文字。解像度がなければ映像の名前のみ
 */
export function moreButtonText(source: string, resolution: string | null): string {
  return resolution === null ? source : `${source}・${resolution}`;
}

/** 再生画面の面のタブ（番組情報、同じシリーズ、場面の検索） */
export type WatchTab = 'info' | 'series' | 'scene';

/** 面のタブの表示名 */
export const WATCH_TAB_LABELS: Record<WatchTab, string> = {
  scene: '場面を検索する',
  series: '同じシリーズ',
  info: '番組情報',
};

/**
 * 面のタブの並びを決める。同じシリーズと場面の検索は、ない番組では出さない
 *
 * @param has 同じシリーズと場面の検索が、その番組にあるか
 * @returns 左から順のタブ
 */
export function watchTabs(has: { series: boolean; scene: boolean }): WatchTab[] {
  const tabs: WatchTab[] = [];
  if (has.scene) tabs.push('scene');
  if (has.series) tabs.push('series');
  tabs.push('info');
  return tabs;
}

/** 再生画面の面の状態 */
export interface PanelState {
  /** 面が開いているか */
  open: boolean;
  /** 開いているタブ。閉じているときは、最後に押したボタンのタブ */
  tab: WatchTab;
}

/**
 * 上のボタンを押したとき（PC）の面の状態を返す。開いている面と同じなら閉じ、ちがえば開いてそのタブにする
 *
 * @param state 押す前の面の状態
 * @param tab 押したボタンのタブ
 * @returns 押したあとの面の状態
 */
export function togglePanel(state: PanelState, tab: WatchTab): PanelState {
  return state.open && state.tab === tab ? { open: false, tab } : { open: true, tab };
}
