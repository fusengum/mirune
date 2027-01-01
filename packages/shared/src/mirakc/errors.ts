/**
 * mirakcの設定を作るためのモジュール。設定を作れないときの例外を置く。
 *
 * @module
 */

/** mirakcの設定を作れないときの例外。理由は項目ごとに`issues`に持つ */
export class MirakcConfigError extends Error {
  /**
   * @param issues 設定を作れない理由（1つ以上）
   */
  constructor(readonly issues: readonly string[]) {
    super(`mirakc の設定を作れない\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'MirakcConfigError';
  }
}
