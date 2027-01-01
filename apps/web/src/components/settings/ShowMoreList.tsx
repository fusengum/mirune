/**
 * 長い一覧の先頭の数件のみを出し、「すべてを表示」で残りを広げる一覧。「処理の状況」で使用する。
 *
 * @see docs/design/settings.md §12.5
 * @module
 */

'use client';

import { type ReactNode, useState } from 'react';
import { LIST_COLLAPSE_LABEL, listExpandText } from '../../lib/processing-status-messages';
import local from './ProcessingStatus.module.css';
import styles from './Settings.module.css';

/** 最初に出す行の数 */
export const SHOW_MORE_PREVIEW_ROWS = 3;

/** 先頭の数行のみを出し、残りはボタンで広げる一覧を表示する */
export function ShowMoreList<T>({
  items,
  render,
  preview = SHOW_MORE_PREVIEW_ROWS,
  unit = '本',
}: {
  /** 一覧の項目 */
  items: readonly T[];
  /** 1行を描く（`<li>`を返す。keyも付ける） */
  render: (item: T) => ReactNode;
  /** 最初に出す行の数 */
  preview?: number;
  /** ボタンの数の単位 */
  unit?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const folded = !expanded && items.length > preview + 1;
  const shown = folded ? items.slice(0, preview) : items;
  return (
    <>
      <ul className={styles.list}>{shown.map(render)}</ul>
      {items.length > preview + 1 ? (
        <button
          type="button"
          className={local.moreButton}
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((v) => !v);
          }}
        >
          {expanded ? LIST_COLLAPSE_LABEL : listExpandText(items.length, unit)}
        </button>
      ) : null}
    </>
  );
}
