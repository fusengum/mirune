/**
 * 最初のユーザーを作る画面の部品（ユーザーが0人のときの`/viewers`）。
 *
 * @see docs/design/users.md §5
 * @module
 */
'use client';

import { useState } from 'react';
import { AppIcon } from '../AppIcon';
import {
  VIEWER_FAILED_TEXT,
  VIEWER_FIRST_BUTTON,
  VIEWER_FIRST_LEAD,
  VIEWER_FIRST_TITLE,
  roleFailureText,
  viewerNameProblemText,
} from '../../lib/viewer-messages';
import { ViewerForm, type ViewerFormValue } from './ViewerForm';
import styles from './Viewers.module.css';

/** 最初の人を作る面（ユーザーが0人のとき。docs/design/users.md §5）。作ると、その人を選んだ状態で始まる */
export function FirstViewer({
  next,
}: {
  /** 作ったあとに移るパス */
  next: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async (value: ViewerFormValue) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/viewers', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: value.name, color: value.color, pin: value.pin ?? null }),
      });
      if (response.ok) {
        // 移ったあとは画面が替わるので、busyは戻さない
        window.location.assign(next);
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      setError(
        body?.error === 'empty' ||
          body?.error === 'too_long' ||
          body?.error === 'duplicate' ||
          body?.error === 'limit'
          ? viewerNameProblemText(body.error)
          : (roleFailureText(body?.error) ?? VIEWER_FAILED_TEXT),
      );
    } catch {
      setError(VIEWER_FAILED_TEXT);
    }
    setBusy(false);
  };

  return (
    <main className={styles.page}>
      <p className={styles.brand}>
        <AppIcon className={styles.brandIcon} />
        Mirune
      </p>
      <div className={styles.firstWrap}>
        <div className={styles.card}>
          <h1 className={styles.cardTitle}>{VIEWER_FIRST_TITLE}</h1>
          <p className={styles.cardLead}>{VIEWER_FIRST_LEAD}</p>
          <ViewerForm
            requirePin
            isNew
            initial={{ name: '', color: 'blue', hasPin: false, isAdmin: true }}
            submitLabel={VIEWER_FIRST_BUTTON}
            error={error}
            busy={busy}
            onSubmit={(value) => {
              void create(value);
            }}
          />
        </div>
      </div>
    </main>
  );
}
