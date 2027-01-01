/**
 * 検索の結果の、字幕・音声・テロップで当たった場面の行。検索の画面（`/search`）で使用する。
 *
 * @see docs/design/search-browse.md §4.3
 * @module
 */
'use client';

import Link from 'next/link';
import { useState } from 'react';
import type { SceneHit } from '../../lib/caption-search';
import { sceneStartSec } from '../../lib/scene-jump';
import { formatPlayTime } from '../../lib/player-seek';
import { SCENES_LABEL } from '../../lib/search-messages';
import { markParts } from '../../lib/search-query';
import { sceneView } from '../../lib/search-tile';
import { SceneSourceMark } from '../SceneSourceMark';

/** 当たった場面の1つめのみを出し、残りは「ほかN場面を表示」でその場に開く。押すとその場面の少し手前から再生する */
export function SceneLines({
  scenes,
  mediaId,
}: {
  /** 当たった場面。表示の順 */
  scenes: SceneHit[];
  /** 再生する番組の録画ID */
  mediaId: number;
}) {
  const [open, setOpen] = useState(false);
  const view = sceneView(scenes, open);
  if (view.shown.length === 0) return null;
  return (
    <div className="flex flex-col gap-1" role="group" aria-label={SCENES_LABEL}>
      {view.shown.map((scene) => (
        <Link
          key={`${scene.lineSec}-${scene.text}`}
          href={`/watch/${mediaId}?t=${sceneStartSec(scene.lineSec)}`}
          className="flex min-h-11 items-start gap-2 rounded-list bg-bg px-2 py-1.5 text-caption leading-relaxed text-text! no-underline hover:bg-row-open"
        >
          <span className="min-w-11 flex-none font-bold text-link tabular-nums">
            {formatPlayTime(scene.lineSec, scene.lineSec)}
          </span>
          <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">
            <SceneSourceMark source={scene.source} />
            {markParts(scene.text, scene.ranges).map((part, index) =>
              part.mark ? (
                <mark
                  key={index}
                  className="rounded-badge bg-caption-mark px-0.5 text-caption-text"
                >
                  {part.text}
                </mark>
              ) : (
                <span key={index}>{part.text}</span>
              ),
            )}
          </span>
        </Link>
      ))}
      {view.toggleLabel === null ? null : (
        <button
          type="button"
          aria-expanded={open}
          className="min-h-11 cursor-pointer self-start rounded-control border-none bg-transparent px-2 text-caption font-bold text-link hover:bg-band"
          onClick={() => {
            setOpen((value) => !value);
          }}
        >
          {view.toggleLabel}
        </button>
      )}
    </div>
  );
}
