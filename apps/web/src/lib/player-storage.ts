/**
 * 再生画面が端末に保存する開発用の指定（localStorage）。保存できなくても動く。ブラウザでのみ呼ぶ。
 *
 * @module
 */

/** hls.jsのログを出す指定を保存するlocalStorageのキー */
export const HLS_DEBUG_KEY = 'mirune.hlsDebug';

/**
 * hls.jsの内部ログを出すか（開発者向けの確かめ用）
 *
 * @returns 出すときはtrue。読めなければfalse
 */
export function readDebugFlag(): boolean {
  try {
    return window.localStorage.getItem(HLS_DEBUG_KEY) === '1';
  } catch {
    return false;
  }
}
