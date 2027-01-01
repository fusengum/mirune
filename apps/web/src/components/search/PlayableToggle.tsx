/**
 * 検索の絞り込みの「再生できるもののみ」のチェック（検索画面）。
 *
 * @see docs/design/search-browse.md §5
 * @module
 */

'use client';

import { useState } from 'react';
import { SEARCH_PLAYABLE_ONLY } from '../../lib/search-messages';
import { PILL } from './classes';

/**
 * 「再生できるもののみ」のチェックを表示する（既定は選択）。
 *
 * 外したときだけ`playable=0`を送る（選択はURLに書かない）。チェックの欄そのものは送らない。
 */
export function PlayableToggle({
  initial,
}: {
  /** 最初にチェックが入っているか */
  initial: boolean;
}) {
  const [on, setOn] = useState(initial);
  return (
    <label className={PILL}>
      <input
        type="checkbox"
        checked={on}
        onChange={(event) => {
          setOn(event.currentTarget.checked);
        }}
      />
      {SEARCH_PLAYABLE_ONLY}
      {on ? null : <input type="hidden" name="playable" value="0" />}
    </label>
  );
}
