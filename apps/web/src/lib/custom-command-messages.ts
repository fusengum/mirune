/**
 * 受信コマンドの手入力の案内の文言。
 *
 * 画面では「受信コマンド」と呼ばず、「受信の設定」と呼ぶ。
 *
 * @see docs/design/tuner-command.md
 * @module
 */

/** 手入力を許していないときに、受信の設定の欄の近くに出す案内 */
export const CUSTOM_COMMAND_NOTE =
  '受信の設定は、検出したチューナーのもののみ利用できます。見つからないチューナーのために手動で変更するには、インストーラーか管理コマンドで許可が必要です。';

/**
 * 「アクセス」の設定に出す、手入力の状態の1文を作る。
 *
 * @param allowed 手入力を許可しているか
 * @returns 状態の文
 */
export function customCommandStatusText(allowed: boolean): string {
  return allowed
    ? '受信の設定の手入力は許可されています。画面を開いた人は、録画サーバーで実行される受信のコマンドを変更できます。'
    : '受信の設定の手入力は許可されていません。検出したチューナーの設定のみ利用できます。';
}
