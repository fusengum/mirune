/**
 * ホームの「おすすめに出さない番組」のリンクと、一覧のシート。
 *
 * `DELETE /api/recommendations/hidden/{id}`で、おすすめに戻す。
 *
 * @see docs/design/recommendations.md §9.2
 * @module
 */

'use client';

import { displayText } from '@mirune/shared/domain';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import type { HiddenView } from '../lib/recommendations';
import {
  HIDDEN_FAILED,
  HIDDEN_LEAD,
  HIDDEN_RESTORE,
  HIDDEN_TITLE,
  hiddenLink,
  hiddenToast,
} from '../lib/recommend-messages';
import { RecommendSheet } from './RecommendSheet';
import { RecommendToast } from './RecommendToast';
import styles from './Recommend.module.css';

/** 行の「…」で「おすすめに出さない」を押したとき、この名前で知らせる（行は消えるので、トーストは画面の下のここで持つ） */
export const HIDDEN_EVENT = 'mirune:recommend-hidden';

/**
 * 画面の下の「おすすめに出さない番組（N）」のリンクと、開く面（一覧と「おすすめに戻す」）、押した直後のトースト。1本もなければリンクを出さない。常に描いておく（トーストを受けるため）。
 */
export function HiddenRecommendations({
  hidden,
}: {
  /** おすすめに出さないようにした番組 */
  hidden: HiddenView[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<{ id: number; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const onHidden = (event: Event) => {
      setToast((event as CustomEvent<{ id: number; name: string }>).detail);
    };
    window.addEventListener(HIDDEN_EVENT, onHidden);
    return () => {
      window.removeEventListener(HIDDEN_EVENT, onHidden);
    };
  }, []);

  const dismiss = useCallback(() => {
    setToast(null);
  }, []);
  const close = useCallback(() => {
    setOpen(false);
    setError(null);
  }, []);

  /**
   * おすすめに戻す。失敗なら文を出す。
   *
   * @param id 戻す番組のid
   * @returns 成功ならtrue
   */
  const restore = async (id: number): Promise<boolean> => {
    setError(null);
    try {
      const response = await fetch(`/api/recommendations/hidden/${id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error('failed');
      router.refresh();
      return true;
    } catch {
      setError(HIDDEN_FAILED);
      return false;
    }
  };

  return (
    <>
      {hidden.length === 0 ? null : (
        <p className={styles.foot}>
          <button
            type="button"
            className={styles.linkButton}
            aria-haspopup="dialog"
            onClick={() => {
              setOpen(true);
            }}
          >
            {hiddenLink(hidden.length)}
          </button>
        </p>
      )}
      {open && hidden.length > 0 ? (
        <RecommendSheet title={HIDDEN_TITLE} onClose={close} busy={pending}>
          <p className={styles.sheetLead}>{HIDDEN_LEAD}</p>
          {error === null ? null : (
            <p role="alert" className={styles.error}>
              {error}
            </p>
          )}
          <ul className={styles.items} aria-label={HIDDEN_TITLE}>
            {hidden.map((item) => (
              <li key={item.id} className={styles.item}>
                <span className={styles.itemText}>
                  <span className={styles.itemTitle}>{displayText(item.name)}</span>
                  <span className={styles.itemMeta}>{displayText(item.meta)}</span>
                </span>
                <button
                  type="button"
                  className={styles.button}
                  aria-label={`${displayText(item.name)}を${HIDDEN_RESTORE}`}
                  disabled={pending}
                  onClick={() => {
                    setPending(true);
                    void restore(item.id)
                      .then((ok) => {
                        if (ok && hidden.length === 1) close();
                      })
                      .finally(() => {
                        setPending(false);
                      });
                  }}
                >
                  {HIDDEN_RESTORE}
                </button>
              </li>
            ))}
          </ul>
        </RecommendSheet>
      ) : null}
      {toast === null ? null : (
        <RecommendToast
          message={hiddenToast(displayText(toast.name))}
          onDismiss={dismiss}
          onUndo={() => {
            const id = toast.id;
            setToast(null);
            void restore(id);
          }}
        />
      )}
    </>
  );
}
