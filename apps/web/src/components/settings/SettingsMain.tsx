/**
 * 設定の中身を包む`main`。
 *
 * @see docs/design/immersive-mode.md §3.8
 * @module
 */

'use client';

import { type ReactNode, useEffect, useState } from 'react';
import { type SlideFrom, slideFrom } from '../../lib/settings-motion';
import styles from './Settings.module.css';

/** 前に開いていた設定の項目の位置（ブラウザの中のみ。サーバーでは持たない） */
let lastIndex: number | null = null;

/**
 * 設定の中身を表示する（イマーシブの動きの向きを決める）。目次の順で下の項目から来たら上から、
 * 上の項目から来たら下から入る。向きの使い方はSettings.module.cssの`.main[data-from]`。通常の表示では何も変わらない
 */
export function SettingsMain({
  index,
  children,
}: {
  /** 開いている項目の目次の順 */
  index: number;
  /** 設定の中身 */
  children: ReactNode;
}) {
  // 最初の描画（サーバーとハイドレーション）は`lastIndex`が空なので同じ向きになる。画面の移動で作られたときだけ前の位置を見る
  const [from] = useState<SlideFrom>(() => slideFrom(lastIndex, index));
  useEffect(() => {
    lastIndex = index;
  }, [index]);
  return (
    <main className={styles.main} data-from={from}>
      {children}
    </main>
  );
}
