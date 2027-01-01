/**
 * 録画一覧とホームの行のサムネイルに重ねるマーカー。
 *
 * 左上の番組の状態（録画中・予約・視聴済み）はアイコン、右下の映像の種類（DR・画質・CM）は短い文字。
 * 意味は`label`で伝える（PCのホバーと読み上げ。スマホは一覧の上の「印の見方」）。
 *
 * @module
 */
import { CM_SKIP_BADGE } from './cm-skip-messages';
import { qualityLabels } from './format';
import type { RowSummary } from './program-row';
import type { ProgramListItem } from './programs';
import { RECORDING_BADGE } from './reservation-messages';
import { FINISHED_BADGE } from './watch-messages';

/** マーカーの種類 */
export type ThumbMarkKind =
  'recording' | 'reserved' | 'finished' | 'dr' | 'quality' | 'cm' | 'partial';

/** サムネイルに重ねるマーカー1つ */
export interface ThumbMark {
  kind: ThumbMarkKind;
  /** マーカーに出す短い文字。アイコンのマーカーは`null` */
  text: string | null;
  /** 説明の文（title・読み上げ） */
  label: string;
}

/** 録画の始まりが番組の始まりより遅い（上書きで頭が切り詰められた、途中から録った）。録画一覧と詳細に出す */
export const HEAD_MISSING_LABEL = '番組の頭が欠けています';

/** 予約した番組のマーカーの説明 */
export const RESERVED_MARK_LABEL = '予約した番組';
/** DR（放送画質）のマーカーの説明 */
export const DR_MARK_LABEL = 'DR（放送画質）';
/** DR（放送画質）のみの番組のマーカーの説明 */
export const DR_ONLY_MARK_LABEL = 'DR（放送画質）のみ';
/** DR（放送画質）も残している番組のマーカーの説明 */
export const DR_KEPT_MARK_LABEL = 'DR（放送画質）も残しています';

/** 変換済みの画質の1字（「高画質」→「高」） */
export const qualityShortLabels = { high: '高', standard: '標', long: '長' } as const;

const qualityMark = (quality: string | null): ThumbMark | null =>
  quality !== null && quality in qualityShortLabels
    ? {
        kind: 'quality',
        text: qualityShortLabels[quality as keyof typeof qualityShortLabels],
        label: `変換済み（${qualityLabels[quality as keyof typeof qualityLabels]}）`,
      }
    : null;

/**
 * 行のサムネイルに重ねるマーカーを決める
 *
 * @param item 一覧の番組
 * @param summary 行の要約
 * @param options `drStore`：DR（放送画質）のまま残す間か（ほぼ全番組がDRなので、DRの印を出さない。docs/design/dr-store.md §16.5）
 * @returns `state`は左上の番組の状態、`media`は右下の映像の種類
 */
export function thumbMarks(
  item: Pick<ProgramListItem, 'broadcast' | 'broadcastCopy' | 'reserved' | 'watch'>,
  summary: Pick<RowSummary, 'drOnly' | 'recording' | 'quality' | 'cmSkip'> &
    Partial<Pick<RowSummary, 'headMissing'>>,
  options: { drStore?: boolean } = {},
): { state: ThumbMark[]; media: ThumbMark[] } {
  // DR（放送画質）で見られる。「DRのみ」は画質の印が出ないことで分かる。残している途中・残したかは「残す」のボタンの下に出す
  const dr: ThumbMark | null =
    options.drStore === true
      ? null
      : summary.drOnly
        ? { kind: 'dr', text: 'DR', label: DR_ONLY_MARK_LABEL }
        : item.broadcastCopy === 'copied'
          ? { kind: 'dr', text: 'DR', label: DR_KEPT_MARK_LABEL }
          : item.broadcast.length > 0
            ? { kind: 'dr', text: 'DR', label: DR_MARK_LABEL }
            : null;
  const state: (ThumbMark | null)[] = [
    summary.recording ? { kind: 'recording', text: null, label: RECORDING_BADGE } : null,
    item.reserved ? { kind: 'reserved', text: null, label: RESERVED_MARK_LABEL } : null,
    item.watch?.finished === true ? { kind: 'finished', text: null, label: FINISHED_BADGE } : null,
  ];
  const media: (ThumbMark | null)[] = [
    summary.recording ? null : dr,
    qualityMark(summary.quality),
    summary.cmSkip ? { kind: 'cm', text: 'CM', label: CM_SKIP_BADGE } : null,
    summary.headMissing === true
      ? { kind: 'partial', text: '欠', label: HEAD_MISSING_LABEL }
      : null,
  ];
  return {
    state: state.filter((m) => m !== null),
    media: media.filter((m) => m !== null),
  };
}

/** 「印の見方」の見出し */
export const THUMB_MARK_LEGEND_TITLE = '印の見方';

/**
 * 「印の見方」の並びを、番組の残し方に合わせて選ぶ。DR（放送画質）のまま残す間は、DRの行を出さない（印を出さないため）
 *
 * @param drStore DR（放送画質）のまま残す間か
 * @returns 「印の見方」の並び
 */
export function thumbMarkLegendFor(
  drStore: boolean,
): readonly { marks: readonly ThumbMark[]; text: string }[] {
  return drStore
    ? thumbMarkLegend.filter((entry) => !entry.marks.some((m) => m.kind === 'dr'))
    : thumbMarkLegend;
}

/** 「印の見方」の並び（サムネイルのマーカーと同じ形で見せる） */
export const thumbMarkLegend: readonly { marks: readonly ThumbMark[]; text: string }[] = [
  { marks: [{ kind: 'recording', text: null, label: RECORDING_BADGE }], text: RECORDING_BADGE },
  {
    marks: [{ kind: 'reserved', text: null, label: RESERVED_MARK_LABEL }],
    text: RESERVED_MARK_LABEL,
  },
  { marks: [{ kind: 'finished', text: null, label: FINISHED_BADGE }], text: FINISHED_BADGE },
  {
    marks: [{ kind: 'dr', text: 'DR', label: DR_MARK_LABEL }],
    text: `${DR_MARK_LABEL}。画質の印がない番組は、DRのみです`,
  },
  {
    marks: (['high', 'standard', 'long'] as const).map((q) => ({
      kind: 'quality' as const,
      text: qualityShortLabels[q],
      label: qualityLabels[q],
    })),
    text: `変換済みの画質（${Object.values(qualityLabels).join('・')}）`,
  },
  {
    marks: [{ kind: 'cm', text: 'CM', label: CM_SKIP_BADGE }],
    text: `${CM_SKIP_BADGE}（CMをスキップできます）`,
  },
  {
    marks: [{ kind: 'partial', text: '欠', label: HEAD_MISSING_LABEL }],
    text: HEAD_MISSING_LABEL,
  },
];
