/**
 * 再生の記録のID。ブラウザで使う。
 *
 * @module
 */

/**
 * 再生の記録のID（UUID v4）を作る。LANのhttpなど安全でない接続ではcrypto.randomUUIDが使えないので、
 * getRandomValuesで作る（こちらは使える）
 *
 * @returns 小文字のUUID v4
 */
export function newPlayId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
