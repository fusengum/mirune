/**
 * ユーザーを覚えていない端末のAPI呼び出しを見つけて、選ぶ画面へ移す部品（全画面で使う）。
 *
 * @see docs/design/users.md §5
 * @module
 */
'use client';

import { useEffect, useState } from 'react';
import { VIEWER_REQUIRED_TEXT } from '../../lib/viewer-messages';
import styles from './Viewers.module.css';
import { go } from './switch-viewer';

/**
 * 人ごとのAPIが401`viewer_required`（端末がまだ人を覚えていない）を返したら、「ユーザーを選び直してください。」と
 * 出して選ぶ画面へ移す（docs/design/users.md §5）。APIを呼ぶ部品がそれぞれ受けなくて済むよう、fetchの応答をここで見る。
 * shortcut: fetchを置き換えて見る。APIを呼ぶ部品が増えても漏れないが、XMLHttpRequestは見ない（使っていない）
 */
export function ViewerRequiredGuard() {
  const [shown, setShown] = useState(false);

  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- 置き換える前のfetchを、あとで元に戻す
    const original = window.fetch;
    let moving = false;
    window.fetch = async (...args) => {
      const response = await original.apply(window, args);
      if (response.status === 401 && !moving) {
        const body = (await response
          .clone()
          .json()
          .catch(() => null)) as { error?: string } | null;
        if (body?.error === 'viewer_required') {
          moving = true;
          setShown(true);
          window.setTimeout(() => {
            const here = `${window.location.pathname}${window.location.search}`;
            const target = `/viewers?next=${encodeURIComponent(here)}`;
            go(target);
          }, 1500);
        }
      }
      return response;
    };
    return () => {
      window.fetch = original;
    };
  }, []);

  return shown ? (
    <p className={styles.required} role="alert">
      {VIEWER_REQUIRED_TEXT}
    </p>
  ) : null;
}
