/**
 * 試験用の字幕の単位。
 *
 * aribb24.jsのエンコーダーとmuxerで、字幕管理データと字幕文のPESのペイロードを作る（実際の放送の字幕は使わない）。
 *
 * @module
 */
import {
  ARIBB24ActiveCoordinatePositionSetToken,
  ARIBB24CharacterToken,
  ARIBB24ClearScreenToken,
  ARIBB24JapaneseJIS8Encoder,
  ARIBB24NormalSizeToken,
  ARIBB24SmallSizeToken,
  type ARIBB24Token,
  muxDatagroup,
  muxIndependentPES,
} from 'aribb24.js';
import type { CaptionUnit } from '@mirune/shared/playback';

/**
 * 文字列を、1文字ずつの文字のトークンにする。
 *
 * @param text 文字列
 * @returns トークンの並び
 */
export const chars = (text: string): ARIBB24Token[] =>
  Array.from(text).map((c) => ARIBB24CharacterToken.from(c));
/**
 * 位置を指定して書くトークンを作る（放送の字幕もこの指定を使う）
 *
 * @param x 画面のドット位置（横）
 * @param y 画面のドット位置（縦。文字の下端）
 * @returns トークン
 */
export const at = (x: number, y: number): ARIBB24Token =>
  ARIBB24ActiveCoordinatePositionSetToken.from(x, y);
/**
 * 小さい文字にするトークンを作る。
 *
 * @returns トークン
 */
export const small = (): ARIBB24Token => ARIBB24SmallSizeToken.from();
/**
 * 通常の大きさの文字にするトークンを作る。
 *
 * @returns トークン
 */
export const normal = (): ARIBB24Token => ARIBB24NormalSizeToken.from();

function pes(data: ArrayBufferLike): Uint8Array {
  return new Uint8Array(muxIndependentPES({ tag: 'Caption', data: new Uint8Array(data) }));
}

/**
 * 字幕管理データの単位を作る。
 *
 * @param pts PTS（秒）
 * @param group 字幕の組（0がA、1がB）
 * @param languages 言語番号の並び（0が第1言語）
 * @returns 字幕の単位
 */
export function managementUnit(pts: number, group: 0 | 1 = 0, languages: number[] = [0]) {
  const payload = pes(
    muxDatagroup({
      tag: 'CaptionManagement',
      group,
      timeControlMode: 0,
      units: [],
      languages: languages.map((lang) => ({
        lang,
        displayMode: 0b0000 as const,
        iso_639_language_code: lang === 0 ? 'jpn' : 'eng',
        rollup: 0 as const,
        format: 0,
        TCS: 0 as const,
      })),
    }),
  );
  return { pts, payload, management: true } satisfies CaptionUnit;
}

/**
 * 字幕文の単位を作る。
 *
 * @param pts PTS（秒）
 * @param tokens 画面に書く内容（先頭の画面消去は付ける）
 * @param options 字幕の組（`group`）と言語番号（`lang`）。省略すると組Aの第1言語
 * @returns 字幕の単位
 */
export function statementUnit(
  pts: number,
  tokens: ARIBB24Token[],
  options: { group?: 0 | 1; lang?: number } = {},
) {
  const units = new ARIBB24JapaneseJIS8Encoder().encode([
    ARIBB24ClearScreenToken.from(),
    ...tokens,
  ]);
  const payload = pes(
    muxDatagroup({
      tag: 'CaptionStatement',
      group: options.group ?? 0,
      lang: options.lang ?? 0,
      timeControlMode: 0,
      units,
    }),
  );
  return { pts, payload, management: false } satisfies CaptionUnit;
}
