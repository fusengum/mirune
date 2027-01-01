/**
 * 放送で送られている局ロゴ（ARIB STD-B21のCDT）の種類と、番組表に出す種類の選び方。
 * 種類（logo_type）と大きさ：0 = 48×24、1 = 36×24、2 = 48×27、3 = 72×36、4 = 54×36、5 = 64×36（実測と同じ）。
 *
 * @module
 */

/** 局ロゴの種類（logo_type） */
export const LOGO_TYPES = [0, 1, 2, 3, 4, 5] as const;
/** 局ロゴの種類 */
export type LogoType = (typeof LOGO_TYPES)[number];

/**
 * 番組表の見出しに出す種類。先のものを優先する（5は16:9の画面向けの64×36、3は72×36）。
 * 集めるときは、この中のどれかが局ごとに1つ届けば足りる（ほかの種類は届いた分だけ残す）。
 */
export const LOGO_DISPLAY_TYPES = [5, 3] as const;

/**
 * 種類が番組表の表示向けか調べる。
 *
 * @param type ロゴの種類
 * @returns 表示向けの順位。向いているほど小さい（0が最優先）。向いていなければnull
 */
export function logoDisplayRank(type: number): number | null {
  const rank = (LOGO_DISPLAY_TYPES as readonly number[]).indexOf(type);
  return rank < 0 ? null : rank;
}

/**
 * 局に結びつけるロゴのID。mirakcのlogoId（SDTのlogo_id）がnull、または範囲外なら「なし」。
 * 0はNHKの正しいIDなので、偽の値としては扱わない（`!logoId`と書かない）。
 * 地デジは9ビット（0〜511）。
 *
 * @param value mirakcのlogoId
 * @returns ロゴのID。「なし」ならnull
 */
export function normalizeLogoId(value: number | null | undefined): number | null {
  if (value == null || !Number.isInteger(value) || value < 0 || value > 0xffff) return null;
  return value;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * PNGの幅と高さをIHDRから読む。
 *
 * @param png PNGのバイト列
 * @returns 幅と高さ（ピクセル）。PNGでなければnull
 */
export function readPngSize(png: Uint8Array): { width: number; height: number } | null {
  const buf = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
