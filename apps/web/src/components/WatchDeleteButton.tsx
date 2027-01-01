/**
 * 再生画面（`/watch/{mediaId}`）の「削除する」ボタン（`WatchDeleteButton`）。
 *
 * 削除の操作は`DeleteReservedButton`が行い、このファイルは消したあとの移動先を戻るリンクと同じにする。
 *
 * @see docs/design/playback.md
 * @module
 */

'use client';

import type { BackPathTarget } from '../lib/watch-back-nav';
import { DeleteReservedButton } from './DeleteReservedButton';
import { useWatchBack } from './useWatchBack';

/** 再生画面の「削除する」。消したあとは、戻るリンクと同じ画面へ移る（消した番組へは戻らない） */
export function WatchDeleteButton({
  programId,
  kept,
  initial,
  fallback,
}: {
  /** 削除する番組のid */
  programId: number;
  /** 残している番組か。確認の文に「残すのもやめます」が加わる */
  kept: boolean;
  /** サーバーが記録（cookie）から決めた戻り先 */
  initial: BackPathTarget;
  /** このタブの記録で戻り先が決まらないときの戻り先 */
  fallback: BackPathTarget;
}) {
  const back = useWatchBack(initial, fallback);
  return (
    <DeleteReservedButton
      programId={programId}
      kept={kept}
      after={{ kind: 'go', href: back.href }}
    />
  );
}
