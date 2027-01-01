/**
 * 操作部と「その他」のメニューに出す選択（解像度・音声・再生する映像・速さ）の組み立て。副作用なし。
 * 選んだときの動き（始め直しなど）は呼び出し側が渡す。
 *
 * @see docs/design/playback.md §6.3
 * @module
 */
import {
  type AudioLabel,
  type Resolution,
  isResolution,
  pickResolution,
  resolutionLabel,
} from '@mirune/shared/domain';
import type { AudioSelection } from '@mirune/shared/playback';
import { audioOptions, isSameAudio, selectedAudioOption } from './player-audio';
import { PLAYBACK_SPEEDS, speedLabel } from './player-seek';
import { resolutionOptions } from './playback-start';
import type { Variant } from './player-types';
import { PARTIAL_SOURCE_HINT } from './watch-messages';

/** 操作部の「再生する映像」の表記（短い形。文中の「DR（放送画質）」はdocs/design/ui-wording.md） */
export const VARIANT_LABEL: Record<Variant, string> = {
  broadcast: 'DR',
  converted: '変換済み',
};

/** 選択肢1つ */
export interface Choice {
  /** 選んだときに渡す値 */
  value: string;
  /** 画面に出す名前 */
  label: string;
}

/** 解像度の選択のメニュー */
export interface ResolutionMenu {
  /** 操作部のボタンに出す、いまの解像度の名前 */
  label: string;
  /** 選べる解像度 */
  items: Choice[];
  /** いま選んでいる値 */
  selected: string;
  /** 選んだときの動き */
  onSelect: (value: string) => void;
  /** メニューの下に出す項目（「この解像度を既定にする」） */
  footer: { label: string; disabled?: boolean; onClick: () => void };
}

/**
 * 解像度の選択（元の映像の高さ以下。放送画質は変換できるもののみ、変換済みは元の解像度も）。
 * 選べる解像度が2つに満たない・まだ分からないときはnull
 *
 * @param input 再生する映像、元の映像の高さ、既定の解像度、いまの解像度、選んだときの動き
 * @returns メニュー。選べないときはnull
 */
export function buildResolutionMenu(input: {
  /** 再生する映像 */
  variant: Variant;
  /** 元の映像の高さ（画素） */
  sourceHeight: number;
  /** 利用者の既定の解像度 */
  defaultResolution: Resolution;
  /** いま再生している解像度（サーバーの答え）。まだなければnull */
  resolution: Resolution | null;
  /** このセッションで「既定にする」を保存した解像度 */
  defaultSaved: Resolution | null;
  /** 解像度を選んだときの動き */
  onSelect: (value: Resolution) => void;
  /** 「この解像度を既定にする」を押したときの動き */
  onSaveDefault: (value: Resolution) => void;
}): ResolutionMenu | null {
  const options = resolutionOptions({ sourceHeight: input.sourceHeight });
  const { resolution } = input;
  if (resolution === null || options.length < 2) return null;
  const effectiveDefault = pickResolution(input.defaultResolution, options);
  return {
    label: resolutionLabel(resolution),
    items: options.map((value) => ({ value, label: resolutionLabel(value) })),
    selected: resolution,
    onSelect: (value) => {
      if (isResolution(value)) input.onSelect(value);
    },
    footer:
      resolution === effectiveDefault || input.defaultSaved === resolution
        ? { label: '既定の解像度です。', disabled: true, onClick: () => undefined }
        : {
            label: 'この解像度を既定にする',
            onClick: () => {
              input.onSaveDefault(resolution);
            },
          },
  };
}

/** 音声の選択のメニュー */
export interface AudioMenu {
  /** 操作部のボタンに出す、いまの音声の名前 */
  label: string;
  /** 狭い画面では選んだ音声の名前は出さず「音声」だけにする（操作部が横にはみ出さないように） */
  shortLabel: string;
  /** 選べる音声 */
  items: Choice[];
  /** いま選んでいる値 */
  selected: string;
  /** 選んだときの動き */
  onSelect: (value: string) => void;
}

/**
 * 音声の選択（主音声・副音声・二か国語の主／副）。選べるときのみ
 *
 * @param input 音声の名前、音声の数、いま選んでいる音声、選んだときの動き
 * @returns メニュー。選べないときはnull
 */
export function buildAudioMenu(input: {
  /** 番組の音声の名前 */
  audios: AudioLabel[];
  /** 音声の数 */
  audioCount: number;
  /** いま選んでいる音声 */
  audio: AudioSelection;
  /** 音声を選んだときの動き */
  onSelect: (selection: AudioSelection) => void;
}): AudioMenu | null {
  const choices = audioOptions(input.audios, input.audioCount);
  const selected = selectedAudioOption(choices, input.audio);
  if (choices.length < 2 || selected === undefined) return null;
  return {
    label: selected.label,
    shortLabel: '音声',
    items: choices.map((option) => ({ value: option.value, label: option.label })),
    selected: selected.value,
    onSelect: (value) => {
      const option = choices.find((o) => o.value === value);
      if (option === undefined || isSameAudio(option.selection, input.audio)) return;
      input.onSelect(option.selection);
    },
  };
}

/** 再生する映像の選択のメニュー */
export interface SourceMenu {
  /** 操作部のボタンに出す、いまの映像の名前 */
  label: string;
  /** 選べる映像。`hint`は名前に添える文（なければnull） */
  items: { value: Variant; label: string; hint: string | null }[];
  /** いま選んでいる映像 */
  selected: Variant;
  /** DRと変換済みの両方があり、切り替えられるか */
  switchable: boolean;
  /** 選んだときの動き */
  onSelect: (value: string) => void;
}

/**
 * どちらの映像で見ているか（両方あれば切り替えられる。DRには期限の文を添える）
 *
 * @param input いま見ている映像、各映像があるか、DRの期限の文、選んだときの動き
 * @returns メニュー
 */
export function buildSourceMenu(input: {
  /** いま見ている映像 */
  variant: Variant;
  /** タイムラインのどれかの録画にある映像 */
  has: Record<Variant, boolean>;
  /** 一部の録画にしかない映像（録画が分かれた番組。「一部のみ」を添える）。なければ省く */
  partial?: Record<Variant, boolean>;
  /** DRの期限などの文（録画ごとの期限のうち最も早いもの）。なければnull */
  broadcastHint: string | null;
  /** 映像を選んだときの動き */
  onSelect: (value: Variant) => void;
}): SourceMenu {
  return {
    label: VARIANT_LABEL[input.variant],
    items: (['broadcast', 'converted'] as const).flatMap((value) => {
      if (!input.has[value]) return [];
      const hint = [
        input.partial?.[value] === true ? PARTIAL_SOURCE_HINT : null,
        value === 'broadcast' ? input.broadcastHint : null,
      ].filter((text) => text !== null);
      return [
        { value, label: VARIANT_LABEL[value], hint: hint.length === 0 ? null : hint.join('・') },
      ];
    }),
    selected: input.variant,
    switchable: input.has.broadcast && input.has.converted,
    onSelect: (value) => {
      if (value === 'broadcast' || value === 'converted') input.onSelect(value);
    },
  };
}

/**
 * 再生速度の選択肢（狭い画面の「その他」の中。PCの幅では1つのボタンで巡る）
 *
 * @param speed いまの再生速度
 * @param onSelect 速度を選んだときの動き
 * @returns 選択肢と、選んでいる値、選んだときの動き
 */
export function buildSpeedMenu(
  speed: number,
  onSelect: (value: number) => void,
): { items: Choice[]; selected: string; onSelect: (value: string) => void } {
  return {
    items: PLAYBACK_SPEEDS.map((value) => ({ value: String(value), label: speedLabel(value) })),
    selected: String(speed),
    onSelect: (value) => {
      onSelect(Number(value));
    },
  };
}
