/**
 * 再生画面（`/watch/{mediaId}`）の戻るリンク（`WatchBackBand`）。
 *
 * 来た画面へ戻る。戻り先の決め方は`lib/watch-back-nav.ts`。
 *
 * @see docs/design/layout.md
 * @module
 */

'use client';

import type { BackPathTarget } from '../lib/watch-back-nav';
import { BackBand } from './BackBand';
import { useWatchBack } from './useWatchBack';

/** 再生画面の戻るリンク。来た画面へ戻る（lib/watch-back-nav.ts） */
export function WatchBackBand({
  initial,
  fallback,
  note,
}: {
  /** サーバーが記録（cookie）から決めた戻り先。最初の描画で使う */
  initial: BackPathTarget;
  /** このタブの記録で戻り先が決まらないときの戻り先 */
  fallback: BackPathTarget;
  /** 戻るリンクに添える文。なければnull */
  note: string | null;
}) {
  const back = useWatchBack(initial, fallback);
  return <BackBand href={back.href} label={back.label} note={note} onClick={back.onClick} />;
}
