/**
 * インストーラーが検出した、録画サーバーのカードリーダー。
 *
 * インストーラーが`deploy/.env`の`MIRUNE_DETECTED_CARD_READER`に書き、composeがwebに渡す。
 * チューナーは、初期設定がISDBScannerで確認する。準備の確認にだけ使う（利用者は選び直せる）。
 * 値が分からなければnullを返し、画面は何も決めつけない。
 *
 * @see docs/design/installer.md §18
 * @see docs/design/isdb-scanner.md
 * @module
 */
import type { WebEnv } from '@mirune/shared/env';

/** インストーラーが検出した機器 */
export interface DetectedDevices {
  /** カードリーダーを検出したか。インストーラーが調べていなければnull */
  cardReader: boolean | null;
}

/**
 * 環境変数から、検出した機器を読む。
 *
 * @param env `MIRUNE_DETECTED_CARD_READER`を含む環境変数
 * @returns 検出した機器。値が`yes`・`no`のどちらでもなければ、`cardReader`はnull
 */
export function readDetectedDevices(
  env: Pick<WebEnv, 'MIRUNE_DETECTED_CARD_READER'>,
): DetectedDevices {
  const card = env.MIRUNE_DETECTED_CARD_READER?.trim().toLowerCase();
  const cardReader = card === 'yes' ? true : card === 'no' ? false : null;
  return { cardReader };
}
