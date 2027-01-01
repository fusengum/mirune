/**
 * 共通のレイアウトの表示に失敗したときのエラー画面（Next.jsの`global-error.tsx`）。
 *
 * @module
 */
'use client';

import {
  RENDER_FAILED_BUTTON,
  RENDER_FAILED_TEXT,
  RENDER_FAILED_TITLE,
} from '../lib/error-messages';

/** 共通のレイアウトの表示に失敗したときの画面。スタイルを使わず、文と再読み込みのボタンだけを出す */
export default function GlobalError({
  reset,
}: {
  /** 表示中に起きた例外 */
  error: Error;
  /** 表示をもう一度試みる関数 */
  reset: () => void;
}) {
  return (
    <html lang="ja">
      <body>
        <main>
          <h1>{RENDER_FAILED_TITLE}</h1>
          <p>{RENDER_FAILED_TEXT}</p>
          <button type="button" onClick={reset}>
            {RENDER_FAILED_BUTTON}
          </button>
        </main>
      </body>
    </html>
  );
}
