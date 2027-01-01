/**
 * encoderが返したmetricsの値を数値にそろえるヘルパー。
 *
 * @module
 */

/**
 * encoderが返したmetricsの数値を整数にそろえる。
 *
 * @param value - encoderが返した値
 * @returns 0以上の有限の数なら整数に丸めた値。それ以外は`null`
 */
export const numberOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
