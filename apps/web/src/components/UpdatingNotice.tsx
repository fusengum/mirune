/**
 * ホームの更新中の知らせ。全員に、中立の色と`role="status"`で表示する。
 *
 * ホームを開いたまま更新が終わっても消えるように、全録の状態のアイコンと同じ読み直しを受け取る。
 *
 * @see docs/design/release-update.md §7.3
 * @module
 */

'use client';

import { useEffect, useState } from 'react';
import { UPDATE_RUNNING_NOTICE } from '../lib/release-messages';
import { riseStyle } from '../lib/rise';
import { subscribeStatus } from './StatusBell';

/**
 * 更新中の知らせの1行。更新中でなければ何も出さない。
 *
 * @param props - 部品の引数
 * @param props.initial - 画面を作ったときに更新中だったか
 * @returns 知らせか、null
 */
export function UpdatingNotice({ initial }: { initial: boolean }) {
  const [updating, setUpdating] = useState(initial);

  useEffect(
    () =>
      subscribeStatus((fetched) => {
        // 読めなかったとき（置き換えの間など）は、前の表示のままにする
        if (fetched !== null) setUpdating(fetched.updating);
      }),
    [],
  );

  if (!updating) return null;
  return (
    <p
      role="status"
      className="rise m-0 rounded-control border border-border-soft bg-surface px-4 py-3 text-small font-bold text-text"
      style={riseStyle(0)}
    >
      {UPDATE_RUNNING_NOTICE}
    </p>
  );
}
