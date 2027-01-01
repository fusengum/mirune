/**
 * 中のリンク（再生画面へ）を押したとき、移った先で自動的に再生を始めるようにする。
 *
 * @module
 */

'use client';

import type { ReactNode } from 'react';
import { playNowFrom } from '../lib/play-next';

/**
 * 中のリンク（再生画面へ）を押したとき、移った先のプレーヤーが押さなくても始めるようマーカーを書く（lib/play-next.ts）。
 * マーカーはタブの間・1回きりなので、読み直し・戻る・共有したURLでは始まらない
 */
export function PlayNow({
  programId,
  children,
}: {
  /** 再生画面で開始する番組の番号 */
  programId: number;
  /** 再生画面へのリンクを含む中身 */
  children: ReactNode;
}) {
  return (
    <span
      style={{ display: 'contents' }}
      onClickCapture={(event) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        ) {
          return;
        }
        playNowFrom(programId);
      }}
    >
      {children}
    </span>
  );
}
