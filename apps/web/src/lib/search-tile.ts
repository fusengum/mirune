/**
 * 検索の結果のカードと場面の行の決まり（副作用なし）。
 *
 * @see docs/design/search-browse.md §4.3
 * @module
 */
import type { SceneHit } from './caption-search';
import type { ProgramStatus } from './guide-status';
import type { ProgramListItem } from './programs';
import { isRecordingBroadcast } from './media-states';
import { CLOSE_SCENES_TEXT, moreScenesText } from './search-messages';

/** カードに重ねる表示。録画中、処理中（変換待ち・変換中）、または何も重ねない */
export type CardOverlay = 'recording' | 'processing' | null;

/**
 * サムネイルのない番組のカードに重ねる表示を決める。録画中、またはサムネイルがこれから作られる（変換待ち・変換中）。
 *
 * @param status - 番組の状態
 * @returns 重ねる表示
 */
export const cardOverlay = (status: ProgramStatus): CardOverlay =>
  status.kind === 'recording'
    ? 'recording'
    : status.kind === 'converting' || status.kind === 'queued'
      ? 'processing'
      : null;

/**
 * 録画一覧の項目に重ねる表示を決める。変換済みがあれば何も重ねない。
 *
 * @param item - 録画一覧の項目
 * @returns 重ねる表示
 */
export function listItemOverlay(
  item: Pick<ProgramListItem, 'media' | 'broadcast' | 'pending'>,
): CardOverlay {
  if (item.media.length > 0) return null;
  if (item.broadcast.some((b) => isRecordingBroadcast(b.status))) return 'recording';
  return item.pending === null ? null : 'processing';
}

/** 検索の結果に出す場面の行 */
export interface SceneView {
  /** 出す場面 */
  shown: SceneHit[];
  /** 閉じていて出していない場面の数 */
  hiddenCount: number;
  /** 開閉のボタンの文。場面が1つ以下ならnull */
  toggleLabel: string | null;
}

/**
 * 当たった場面のうち、出すものを決める。閉じているときは1つめのみ。
 *
 * @param scenes - 当たった場面
 * @param open - 開いているか
 * @returns 出す場面とボタンの文
 */
export function sceneView(scenes: readonly SceneHit[], open: boolean): SceneView {
  if (scenes.length <= 1) return { shown: [...scenes], hiddenCount: 0, toggleLabel: null };
  if (open) return { shown: [...scenes], hiddenCount: 0, toggleLabel: CLOSE_SCENES_TEXT };
  const hiddenCount = scenes.length - 1;
  return { shown: scenes.slice(0, 1), hiddenCount, toggleLabel: moreScenesText(hiddenCount) };
}

/**
 * 確定したEnterかを調べる。日本語入力の変換を確定するEnter（isComposing、keyCode 229）は含めない。
 *
 * @param event - キーボードのイベント
 * @returns 確定したEnterならtrue
 */
export const isPlainEnter = (event: {
  key: string;
  isComposing: boolean;
  keyCode: number;
}): boolean => event.key === 'Enter' && !event.isComposing && event.keyCode !== 229;
