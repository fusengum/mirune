/**
 * chapter_exe（tobitti0/chapter_exe）の引数の組み立て。
 *
 * 無音と場面の切り替わりの位置を`chapter.txt`に書き、join_logo_scpの`-inscp`に渡す。中身はjoin_logo_scpが読むので、
 * Miruneでは読まない。入力の動画は、隣の`<入力>.dtvi`（dtvindexの索引）があれば使い回す。
 * 呼び出す外部コマンドはchapter_exe。
 *
 * @see docs/design/cm-detection.md §4.5
 * @module
 */

/** 無音とみなす音量の閾値と、無音が続く最短のフレーム数（検証で使った値。docs/design/cm-detection.md §3.1） */
export const CHAPTER_EXE_SILENCE = { threshold: 8, minFrames: 4 } as const;

/**
 * chapter_exeの引数を作る。
 *
 * @param input 入力動画（`media`）と、`chapter.txt`の出力先（`output`）
 * @returns chapter_exeの引数
 */
export function chapterExeArgs(input: { media: string; output: string }): string[] {
  return [
    '-v',
    input.media,
    '-s',
    String(CHAPTER_EXE_SILENCE.threshold),
    '-e',
    String(CHAPTER_EXE_SILENCE.minFrames),
    '-o',
    input.output,
  ];
}
