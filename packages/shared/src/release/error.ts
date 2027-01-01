/**
 * 新しいバージョンの確認の失敗。
 *
 * @module
 */
import type { ReleaseErrorKind } from './latest';

/** 確認の失敗。トークンやURLを含めないよう、種類とHTTPのステータスのみを持つ */
export class ReleaseError extends Error {
  /**
   * @param kind - 理由の種類
   * @param status - HTTPのステータス（応答があったとき）
   */
  constructor(
    readonly kind: ReleaseErrorKind,
    readonly status?: number,
  ) {
    super(`release check failed: ${kind}${status === undefined ? '' : ` (${status})`}`);
    this.name = 'ReleaseError';
  }
}
