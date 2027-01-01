/**
 * 再生画面の「同じシリーズ」のカードに出す、1行ぶんの表示用の値を作る（副作用なし）。
 *
 * 同じシリーズで再生できる回を、新しい順に数本並べる。並びと件数はSQLが決める（`series.ts`）。
 *
 * @module
 */
import { describeSeries } from '@mirune/shared/domain';
import type { WatchProgress } from './watch-resume';

/** カードに並べる回の最大数 */
export const SERIES_EPISODE_LIMIT = 5;

/** カードの1行 */
export interface SeriesEpisode {
  /** 番組の番号 */
  programId: number;
  /** 開く再生画面の番号（変換済みがあればそれ、なければDR（放送画質）） */
  mediaId: number;
  /** サムネイルの絵がある（変換済みの実体と、DR（放送画質）のまま残した番組のDRが持つ） */
  hasThumbnail: boolean;
  /** 回の名前（`第 4 話`。放送に話数がなければ番組名） */
  title: string;
  /** 放送の開始時刻 */
  startAt: Date;
  /** 自分の続きから再生の状態（見ている途中のバーを出す）。見ていなければnull */
  watch: WatchProgress | null;
}

/**
 * 回の名前を決める。放送の番組情報の話数の表記を使い、なければ番組名。
 *
 * @param name - 番組名
 * @param eitSeries - 放送の番組情報のシリーズ（保存してある形のまま）
 * @returns 回の名前
 */
export function episodeTitle(name: string, eitSeries: unknown): string {
  return describeSeries(eitSeries)?.episodeText ?? name;
}

/**
 * 開く再生画面の実体を決める。変換済みを先に、なければDR（放送画質）。どちらもなければnull（再生できない）。
 *
 * @param item - 番組の変換済みの実体とDRの実体
 * @returns 開く実体の番号とサムネイルの有無
 */
export function episodeTarget(item: {
  media: { id: number; hasThumbnail: boolean }[];
  broadcast: { id: number; hasThumbnail?: boolean }[];
}): { mediaId: number; hasThumbnail: boolean } | null {
  const converted = item.media[0];
  if (converted !== undefined) {
    return { mediaId: converted.id, hasThumbnail: converted.hasThumbnail };
  }
  const broadcast = item.broadcast[0];
  return broadcast === undefined
    ? null
    : { mediaId: broadcast.id, hasThumbnail: broadcast.hasThumbnail ?? false };
}
