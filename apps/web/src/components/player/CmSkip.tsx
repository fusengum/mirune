/**
 * 再生画面の「スキップ」ボタン（`CmSkipButton`）と、自動でとばしたときの知らせ（`CmSkipNotice`）。
 *
 * @see docs/design/cm-detection.md §4.16
 * @module
 */

'use client';

import { useEffect, useState } from 'react';
import { CM_AUTO_NOTICE_MS } from '../../lib/player-cm';
import {
  CM_SKIPPED_NOTICE,
  CM_SKIP_ARIA_LABEL,
  CM_SKIP_BACK_ARIA_LABEL,
  CM_SKIP_BACK_LABEL,
  CM_SKIP_LABEL,
} from '../../lib/watch-messages';
import { CmSkipIcon } from '../PlayerIcons';
import styles from '../Player.module.css';

/**
 * 区間の中で出す「スキップ」。映像の右下、シークバーの上に置く。
 * 操作部が隠れていても出す。キーは当てない（Tabで届く）。
 */
export function CmSkipButton({
  onSkip,
}: {
  /** 押したとき、区間の終わりへ移る */
  onSkip: () => void;
}) {
  return (
    <button
      type="button"
      className={styles.cmSkip}
      onClick={onSkip}
      aria-label={CM_SKIP_ARIA_LABEL}
    >
      {CM_SKIP_LABEL}
      <CmSkipIcon />
    </button>
  );
}

/**
 * 自動でとばしたときの知らせ。「CMをとばしました」と「戻る」を3秒出す。フォーカスが中にある間は消さない
 * （キーボードで「戻る」へ移る途中で消えないように）。出し直すときは呼ぶ側がkeyを替える
 */
export function CmSkipNotice({
  onBack,
  onExpire,
}: {
  /** 「戻る」を押したとき、とばした区間の頭へ戻る */
  onBack: () => void;
  /** 表示の時間が過ぎたとき、知らせを消す */
  onExpire: () => void;
}) {
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (focused) return;
    const timer = setTimeout(onExpire, CM_AUTO_NOTICE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [focused, onExpire]);
  return (
    <div
      className={styles.cmNotice}
      onFocus={() => {
        setFocused(true);
      }}
      onBlur={() => {
        setFocused(false);
      }}
    >
      <span role="status">{CM_SKIPPED_NOTICE}</span>
      <button
        type="button"
        className={styles.cmNoticeBack}
        onClick={onBack}
        aria-label={CM_SKIP_BACK_ARIA_LABEL}
      >
        {CM_SKIP_BACK_LABEL}
      </button>
    </div>
  );
}
