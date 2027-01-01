/**
 * 重なる窓を使わない表示で割り込まれたとき、1枚の画面として読み込み直す（`ReloadAsPage`）。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @module
 */

'use client';

import { useEffect } from 'react';

/** 重なる窓を使わない表示で割り込まれたとき、同じアドレスを1枚の画面として読み込み直す（読み込み直しは割り込まない） */
export function ReloadAsPage() {
  useEffect(() => {
    window.location.replace(window.location.href);
  }, []);
  return null;
}
