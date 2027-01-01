/**
 * 再生画面の音声の選択肢。副作用のない関数。
 *
 * 選択肢は2つの情報から作る：
 *   - 放送の番組情報（audios。主音声か、方式（ステレオ・二か国語・解説放送）、言語）
 *   - セッションのPMTに並ぶ音声のESの数（audioCount。先頭が主音声）
 * 別のESの副音声はESの順（index）で選び、二か国語（1本のESに主／副）はdualMonoで左右のどちらかを選ぶ。
 * 番組情報とPMTの対応は「主音声が先頭」とみなす（component_tag 0x10が主音声でPMTの先頭に並ぶ）。
 *
 * @see docs/design/playback.md §11.3
 * @module
 */
import type { AudioLabel } from '@mirune/shared/domain';
import { type AudioSelection, DEFAULT_AUDIO } from '@mirune/shared/playback';

/** 音声のメニューの1項目 */
export interface AudioOption {
  /** メニューの値（`es1`、`dual-sub`） */
  value: string;
  /** 「主音声」「副音声（解説放送（視覚障害者向け））」「副音声（英語）」 */
  label: string;
  /** この項目を選んだときにstreamerへ渡す選び方 */
  selection: AudioSelection;
}

/** ラベルの本体と補足を区切る文字 */
const SEP = '（';

/**
 * ラベルに補足を括弧で添える
 *
 * @param base ラベルの本体（「主音声」など）
 * @param detail 補足（言語、方式）。なければnull
 * @returns 補足があれば`本体（補足）`、なければ本体
 */
function withDetail(base: string, detail: string | null): string {
  return detail === null || detail === '' ? base : `${base}${SEP}${detail}）`;
}

/**
 * 主音声の番組情報を探す
 *
 * @param audios 番組情報の音声
 * @returns 主音声（`main`が真）。なければ先頭。音声がなければundefined
 */
function mainOf(audios: AudioLabel[]): AudioLabel | undefined {
  return audios.find((a) => a.main) ?? audios[0];
}

/**
 * 選択肢を作る。1つしかなければ空の配列（メニューを出さない）。
 *  - 主音声が二か国語（dual mono）：「主音声（日本語）」「副音声（英語）」。どちらもES 0で、dualMonoで選ぶ
 *  - 音声のESが2本以上：「主音声」と、2本目以降を「副音声（解説放送）」「副音声（英語）」のように、番組情報の
 *    副音声の方式や言語を添えて並べる
 *
 * @param audios 放送の番組情報の音声
 * @param audioCount セッションのPMTに並ぶ音声のESの数
 * @returns 選択肢。1つしかなければ空の配列
 */
export function audioOptions(audios: AudioLabel[], audioCount: number): AudioOption[] {
  const main = mainOf(audios);
  const options: AudioOption[] = [];
  if (main?.kind === 'dual_mono') {
    const [first, second] = main.languages;
    options.push({
      value: 'dual-main',
      label: withDetail('主音声', first ?? null),
      selection: { index: 0, dualMono: 'main' },
    });
    options.push({
      value: 'dual-sub',
      label: withDetail('副音声', second ?? null),
      selection: { index: 0, dualMono: 'sub' },
    });
  } else if (audioCount >= 2) {
    options.push({
      value: 'es0',
      label: withDetail('主音声', main?.languages[0] ?? null),
      selection: { index: 0 },
    });
  }
  if (audioCount >= 2) {
    const subs = audios.filter((a) => a !== main);
    for (let index = 1; index < audioCount; index += 1) {
      const info = subs[index - 1];
      const detail =
        info === undefined
          ? null
          : info.kind === 'stereo' || info.kind === 'mono' || info.kind === 'other'
            ? (info.languages[0] ?? null)
            : info.mode;
      options.push({
        value: `es${index}`,
        label: withDetail(audioCount > 2 ? `副音声${index}` : '副音声', detail),
        selection: { index },
      });
    }
  }
  return options.length >= 2 ? options : [];
}

/**
 * 2つの音声の選び方が同じか
 *
 * @param a 選び方
 * @param b 選び方
 * @returns ESの順と二か国語の左右がどちらも同じならtrue
 */
export const isSameAudio = (a: AudioSelection, b: AudioSelection): boolean =>
  a.index === b.index && (a.dualMono ?? null) === (b.dualMono ?? null);

/**
 * いま選んでいる音声に当たる選択肢を探す
 *
 * @param options {@link audioOptions}の結果
 * @param selection いま選んでいる音声
 * @returns 当たる選択肢。なければ主音声、それもなければ先頭。選択肢がなければundefined
 */
export function selectedAudioOption(
  options: AudioOption[],
  selection: AudioSelection,
): AudioOption | undefined {
  return (
    options.find((o) => isSameAudio(o.selection, selection)) ??
    options.find((o) => isSameAudio(o.selection, DEFAULT_AUDIO)) ??
    options[0]
  );
}
