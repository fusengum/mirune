/**
 * 再生画面の操作部と「その他」の枠に出す選択（解像度・音声・再生する映像・速さ）を組み立てるフック。
 *
 * メニューの組み立ては`lib/player-options.ts`。選んだときの動き（始め直し）を結ぶだけで、状態は「既定にした
 * 解像度」のみ。フックにしているのは、動きの関数が内部でrefを読むため、描画の中で関数へ渡すとlint
 * （react-hooks/refs）が止めるから。
 *
 * @module
 */

'use client';

import { useState } from 'react';
import type { AudioLabel, Resolution } from '@mirune/shared/domain';
import type { AudioSelection } from '@mirune/shared/playback';
import {
  buildAudioMenu,
  buildResolutionMenu,
  buildSourceMenu,
  buildSpeedMenu,
} from '../../lib/player-options';
import type { Variant } from '../../lib/player-types';
import type { WatchTimeline } from '../../lib/watch-timeline';

/** {@link usePlayerMenus}の引数 */
interface Options {
  /** 再生している映像の種類 */
  variant: Variant;
  /** 再生する番組の時間軸 */
  timeline: WatchTimeline;
  /** DRの期限の文（録画ごとの期限のうち最も早いもの）。なければnull */
  broadcastHint: string | null;
  /** 元の映像の高さ（px） */
  sourceHeight: number;
  /** 既定の解像度（ユーザーごとの設定） */
  defaultResolution: Resolution;
  /** いま再生している解像度（サーバーの答え）。まだなければnull */
  resolution: Resolution | null;
  /** 音声の一覧 */
  audios: AudioLabel[];
  /** 再生中のセッションの音声の数 */
  audioCount: number;
  /** 選択している音声 */
  audio: AudioSelection;
  /** 選択している再生の速さ */
  speed: number;
  /** 再生の速さを入れる */
  setSpeedTo: (value: number) => void;
  /** 同じ位置（タイムラインの秒）で、解像度・映像・音声を替えて始め直す */
  restartAt: (
    startSec: number,
    change: { variant?: Variant; resolution?: Resolution; audio?: AudioSelection; notice: string },
  ) => void;
  /** いまの位置（タイムラインの秒） */
  currentPosition: () => number;
}

/**
 * 解像度・音声・再生する映像・速さのメニューを作る。解像度の既定の保存は`PUT /api/me/resolution`。
 *
 * @param input 再生の状態と、始め直し・速さの操作
 * @returns 解像度・音声・再生する映像・速さのメニュー
 */
export function usePlayerMenus({
  variant,
  timeline,
  broadcastHint,
  sourceHeight,
  defaultResolution,
  resolution,
  audios,
  audioCount,
  audio,
  speed,
  setSpeedTo,
  restartAt,
  currentPosition,
}: Options) {
  const [defaultSaved, setDefaultSaved] = useState<Resolution | null>(null);
  const resolutionMenu = buildResolutionMenu({
    variant,
    sourceHeight,
    defaultResolution,
    resolution,
    defaultSaved,
    onSelect: (value) => {
      restartAt(currentPosition(), { resolution: value, notice: '解像度の切り替え中です。' });
    },
    onSaveDefault: (chosen) => {
      void fetch('/api/me/resolution', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resolution: chosen }),
      })
        .then((response) => {
          if (response.ok) setDefaultSaved(chosen);
        })
        .catch(() => undefined);
    },
  });
  const audioMenu = buildAudioMenu({
    audios,
    audioCount,
    audio,
    onSelect: (selection) => {
      restartAt(currentPosition(), { audio: selection, notice: '音声の切り替え中です。' });
    },
  });
  // 「再生する映像」は番組全体の希望。どれかの録画にあれば選べ、全部の録画にはない映像には「一部のみ」を添える
  const count = (kind: Variant) => timeline.parts.filter((p) => p[kind] !== null).length;
  const sourceMenu = buildSourceMenu({
    variant,
    has: { broadcast: count('broadcast') > 0, converted: count('converted') > 0 },
    partial: {
      broadcast: count('broadcast') < timeline.parts.length,
      converted: count('converted') < timeline.parts.length,
    },
    broadcastHint,
    onSelect: (value) => {
      restartAt(currentPosition(), { variant: value, notice: '映像の切り替え中です。' });
    },
  });
  const speedMenu = buildSpeedMenu(speed, setSpeedTo);
  return { resolutionMenu, audioMenu, sourceMenu, speedMenu };
}
