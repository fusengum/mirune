/**
 * シークバーに重ねるストーリーボード（サムネイル）を読むフック（再生画面）。
 *
 * `GET /api/storyboards/{id}`の索引と、その画像を読む。
 *
 * @see docs/design/storyboard.md §7
 * @module
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type StoryboardMeta, storyboardMetaSchema } from '@mirune/shared/playback';
import {
  type StoryboardSpan,
  storyboardSheetUrl,
  storyboardTileForLine,
  storyboardTileStyle,
} from '../../lib/storyboard-view';

/** シークバーに重ねる1枚のサムネイル。画像を読み終えているものだけ返す */
export interface StoryboardView {
  /** サムネイルをまとめた画像のURL */
  url: string;
  /** 表示の枠の比率（幅 / 高さ） */
  aspect: number;
  /** 画像から1枚を切り出すCSSの`background-size` */
  backgroundSize: string;
  /** 画像から1枚を切り出すCSSの`background-position` */
  backgroundPosition: string;
}

/** ストーリーボードの読み取りの操作 */
export interface Storyboard {
  /** バーの位置（タイムラインの秒）に当たるサムネイル。サムネイルがない・画像をまだ読んでいないときはnull（時刻だけを出す） */
  viewAt: (lineSec: number) => StoryboardView | null;
  /** その位置の画像を読み始める（バーに触れたとき。読み終えたら`viewAt`がサムネイルを返す） */
  prepare: (lineSec: number) => void;
}

/**
 * ストーリーボードを読む。
 *
 * 候補の実体（いま再生している実体、その次に同じ録画のもう一方）の索引を順に読み、最初にあったものを使う。
 * 全録のリングのDRにはサムネイルを作らないので、DRの再生中は同じ録画の変換済みのサムネイルを出す
 * （再生の0秒の差は0.5秒未満で、サムネイルの間隔10秒より十分小さい。docs/design/storyboard.md §4）。
 * シークバーに重ねる位置の画像は、触れたときに1枚ずつ読む。
 *
 * @param candidates 候補の実体のメディアid（優先順）
 * @param span 再生している録画の、タイムラインの上での位置と範囲
 * @returns 読み取りの操作。どの候補にも索引がない（作成中・作れなかった・保存先の外）ときは`null`
 */
export function useStoryboard(
  candidates: readonly number[],
  span: StoryboardSpan,
): Storyboard | null {
  const key = candidates.join(',');
  const [loaded, setLoaded] = useState<{
    key: string;
    mediaId: number;
    meta: StoryboardMeta;
  } | null>(null);
  const [ready, setReady] = useState<ReadonlySet<string>>(new Set());
  /** 読み始めた画像（URLに実体の番号が入るので、実体が変わっても混ざらない） */
  const requested = useRef(new Set<string>());

  useEffect(() => {
    if (key === '') return;
    const ids = key.split(',').map(Number);
    const abort = new AbortController();
    void (async () => {
      for (const id of ids) {
        const response = await fetch(`/api/storyboards/${String(id)}`, { signal: abort.signal });
        if (!response.ok) continue;
        const parsed = storyboardMetaSchema.safeParse(await response.json());
        if (parsed.success) {
          setLoaded({ key, mediaId: id, meta: parsed.data });
          return;
        }
      }
    })().catch(() => {
      // 読めなかった（中断を含む）。サムネイルなしのまま、時刻だけを出す
    });
    return () => {
      abort.abort();
    };
  }, [key]);

  const current = loaded !== null && loaded.key === key ? loaded : null;
  const meta = current?.meta ?? null;
  const mediaId = current?.mediaId ?? null;
  const { shiftSec, fromSec, toSec } = span;

  /** 位置の画像を読み始める */
  const prepare = useCallback(
    (lineSec: number) => {
      if (meta === null || mediaId === null) return;
      const tile = storyboardTileForLine(meta, { shiftSec, fromSec, toSec }, lineSec);
      if (tile === null) return;
      const url = storyboardSheetUrl(mediaId, tile.sheet);
      if (requested.current.has(url)) return;
      requested.current.add(url);
      const image = new Image();
      image.onload = () => {
        setReady((current) => new Set(current).add(url));
      };
      image.src = url;
    },
    [meta, mediaId, shiftSec, fromSec, toSec],
  );

  return useMemo(() => {
    if (meta === null || mediaId === null) return null;
    return {
      prepare,
      viewAt: (lineSec: number) => {
        const tile = storyboardTileForLine(meta, { shiftSec, fromSec, toSec }, lineSec);
        if (tile === null) return null;
        const url = storyboardSheetUrl(mediaId, tile.sheet);
        if (!ready.has(url)) return null;
        return {
          url,
          aspect: meta.tileWidth / meta.tileHeight,
          ...storyboardTileStyle(meta, tile),
        };
      },
    };
  }, [meta, mediaId, prepare, ready, shiftSec, fromSec, toSec]);
}
