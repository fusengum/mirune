/**
 * 映像の形式（解像度・縦横比）が途中で変わる変換済みの番組（マルチ編成の切り替え）の、区間の一覧。
 *
 * 変換のときに、つないだファイルの中のバイト範囲を記録し、実体の隣の`<実体>.sections.json`に置く。
 * 再生（streamer）は、区間ごとにこのバイト範囲を入力にして、区間ごとのHLSを作る（fMP4の初期化セグメントは1つの形式しか持てない）。
 * 実体と一緒に消える（storyboard.tsの`isStoryboardFileName`）。
 *
 * @see docs/design/convert-direct.md §7
 * @module
 */
import { z } from 'zod';

/** 1つの区間。つないだファイルの中のバイト範囲と、映像の形式 */
export const mediaSectionSchema = z.object({
  /** つないだファイルの中の、この区間のバイト範囲 [startByte, endByte) */
  startByte: z.number().int().nonnegative(),
  endByte: z.number().int().positive(),
  /** 区間の始まり（つないだファイルの先頭からの秒。区間の長さの合計） */
  startSec: z.number().nonnegative(),
  durationSec: z.number().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  dar: z.enum(['4:3', '16:9']),
});

/** 区間の一覧のファイルの形式。区間は2つ以上 */
export const mediaSectionsSchema = z.object({
  sections: z.array(mediaSectionSchema).min(2),
});

/** 1つの区間 */
export type MediaSection = z.infer<typeof mediaSectionSchema>;
/** 区間の一覧 */
export type MediaSections = z.infer<typeof mediaSectionsSchema>;

/**
 * 実体の隣に置く区間の一覧のパス。
 *
 * @param mediaPath 実体のファイルのパス
 * @returns 区間の一覧のパス（拡張子を`.sections.json`に替えたもの）
 */
export const sectionsMetaPath = (mediaPath: string): string =>
  `${mediaPath.replace(/\.[^./]+$/, '')}.sections.json`;

/**
 * 区間の一覧が、ファイルの大きさと合うか（隣の一覧が、置き換えられた実体のものでないか）。
 * 区間がファイルの先頭から隙間なく並び、最後がファイルの大きさと同じとき
 *
 * @param sections 区間の一覧
 * @param fileSize ファイルの大きさ（バイト）
 * @returns 合っていればtrue
 */
export function sectionsMatchFile(sections: MediaSection[], fileSize: number): boolean {
  let at = 0;
  for (const section of sections) {
    if (section.startByte !== at || section.endByte <= section.startByte) return false;
    at = section.endByte;
  }
  return at === fileSize;
}
