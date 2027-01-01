/**
 * ライセンスの画面の文言。
 *
 * 画面の言葉は docs/design/ui-wording.md に従う。
 *
 * @module
 */

export const LICENSES_TITLE = 'ライセンス';
export const LICENSES_LEAD =
  'Miruneのライセンスと、Miruneが使用する第三者のソフトウェアのライセンスです。';
export const LICENSES_MIRUNE_TITLE = 'Mirune';
export const LICENSES_PACKAGES_TITLE = '画面とサーバーに使用するライブラリ';
export const LICENSES_PACKAGES_NOTE =
  'ブラウザに配信するJavaScriptと、Miruneのサーバーと録画・変換の処理に含まれるライブラリです。名前を選択すると、著作権の表示とライセンスの全文を表示します。';
export const LICENSES_TOOLS_TITLE = '録画と変換に使用するプログラム';
export const LICENSES_TOOLS_NOTE =
  '受信、変換、CMの検出などに、別のプログラムとして使用します。ライセンスと入手先は次のとおりです。';
export const LICENSES_TOOLS_OPEN_LABEL = 'プログラムのライセンスと入手先を表示';
export const LICENSES_UNAVAILABLE =
  'ライセンスのファイルを表示できません。イメージを作成し直してください。';

/**
 * ライセンスの件数の表示を作る。
 *
 * @param count 件数
 * @returns `12件`の形の文
 */
export function licensesCountText(count: number): string {
  return `${String(count)}件`;
}
