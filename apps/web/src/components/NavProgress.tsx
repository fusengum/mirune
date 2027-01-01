/**
 * 画面の移動中にいちばん上へ出す細い線。
 *
 * @see docs/design/motion.md §2.1
 * @module
 */

'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { createNavProgress, isNavigationClick } from '../lib/nav-progress';
import styles from './NavProgress.module.css';

/**
 * 画面の移動中に、いちばん上に細い線を出す。
 * Next.jsには画面全体の移動の始まりを知らせる仕組みがないので、リンクの押下（キャプチャのフェーズで受ける）と戻る・進むを始まりとし、
 * URL（パスとクエリ）が変わったら終わりとする。押したことを示すだけの飾りなので、読み上げには出さない
 */
export function NavProgress() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const [visible, setVisible] = useState(false);

  // URLが変わるたびに作り直す。後始末で前の移動の線を隠す
  useEffect(() => {
    const progress = createNavProgress(setVisible);
    const onClick = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest('a') : null;
      if (
        anchor instanceof HTMLAnchorElement &&
        isNavigationClick(event, anchor, window.location.href)
      ) {
        progress.start();
      }
    };
    document.addEventListener('click', onClick, true);
    window.addEventListener('popstate', progress.start);
    return () => {
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('popstate', progress.start);
      progress.stop();
    };
  }, [pathname, search]);

  return visible ? <div className={styles.bar} aria-hidden="true" /> : null;
}
