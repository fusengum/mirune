/**
 * 画面の表示（通常／イマーシブ）の選択カード。個人設定で使用する。
 *
 * @see docs/design/immersive-mode.md §3.1
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import {
  DISPLAY_MODE_TITLE,
  IMMERSIVE_MODE_NOTE,
  type DisplayMode,
  displayModeLabels,
  displayModes,
  saveDisplayMode,
} from '../../lib/display-mode';
import styles from './Settings.module.css';

/**
 * 画面の表示（通常／イマーシブ）。端末ごと・ブラウザごとに覚える（ユーザーごとの設定ではない）。
 * 見た目と形だけが変わるテーマなので、幅の目安は出さない。選択するとcookieに書いて、画面を読み直す。
 */
export function DisplayModeCard({
  mode,
}: {
  /** 現在の表示 */
  mode: DisplayMode;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const choose = (next: DisplayMode) => {
    if (next === mode) return;
    saveDisplayMode(next);
    startTransition(() => {
      router.refresh();
    });
  };

  return (
    <section className={styles.card} aria-labelledby="display-heading" aria-busy={pending}>
      <h2 id="display-heading" className={styles.cardTitle}>
        {DISPLAY_MODE_TITLE}
      </h2>
      <p className={styles.cardNote}>{IMMERSIVE_MODE_NOTE}</p>
      <div className={styles.fieldRow} role="radiogroup" aria-label={DISPLAY_MODE_TITLE}>
        {displayModes.map((value) => (
          <label key={value} className={styles.check}>
            <input
              type="radio"
              name="display-mode"
              value={value}
              checked={value === mode}
              disabled={pending}
              onChange={() => {
                choose(value);
              }}
            />
            {displayModeLabels[value]}
          </label>
        ))}
      </div>
    </section>
  );
}
