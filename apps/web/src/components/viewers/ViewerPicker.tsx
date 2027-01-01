/**
 * `/viewers` 「ユーザーを選択してください」の画面の部品。
 *
 * @see docs/design/users.md §13
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { type CSSProperties, startTransition, useRef, useState } from 'react';
import { AppIcon } from '../AppIcon';
import { Morph } from '../Glide';
import {
  PIN_BACK_LABEL,
  PIN_LEAD,
  PIN_WAIT_TEXT,
  PIN_WRONG_TEXT,
  VIEWER_FAILED_TEXT,
  VIEWER_PICK_TITLE,
  pinFaceTitle,
} from '../../lib/viewer-messages';
import { viewerMorphName } from '../../lib/morph-names';
import type { ViewerInfo } from '../../lib/viewers';
import settings from '../settings/Settings.module.css';
import { PinInput } from './PinInput';
import { ViewerAvatar } from './ViewerAvatar';
import styles from './Viewers.module.css';

/**
 * 選ぶ画面「ユーザーを選択してください」と、PINの面（同じ画面の中身が替わる。docs/design/users.md §13）。
 * 選ぶと、この端末がその人を覚え、もとの画面へ移る。左右のキーで人を移れる。
 */
export function ViewerPicker({
  viewers,
  next,
  initialPinFor = null,
  immersive = false,
}: {
  /** 選べるユーザーの一覧 */
  viewers: readonly ViewerInfo[];
  /** 選んだあとに移るパス */
  next: string;
  /** 最初からPINの面にする人（上のメニューでPINのある人を選んだとき） */
  initialPinFor?: number | null;
  /** イマーシブ：丸が順に現れ、選んだ丸が上のメニューの右の丸へ移動する（docs/design/immersive-mode.md §3.3） */
  immersive?: boolean;
}) {
  const router = useRouter();
  const [target, setTarget] = useState<ViewerInfo | null>(
    viewers.find((v) => v.id === initialPinFor && v.hasPin) ?? null,
  );
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);

  const choose = async (viewer: ViewerInfo, pinValue?: string) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/viewers/${viewer.id}/select`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(pinValue === undefined ? {} : { pin: pinValue }),
      });
      if (response.ok) {
        // PINのない管理者（移行の直後）は、PINの設定の面へ移す（docs/design/users.md §20.5）
        const body = (await response.json().catch(() => null)) as {
          pinSetupRequired?: boolean;
        } | null;
        const destination = body?.pinSetupRequired === true ? '/user' : next;
        // 移ったあとは画面が替わるので、busyは戻さない。全体を読み直さず画面の移動（router）で移し、選んだ人の丸が
        // 上のメニューの丸へつながる遷移になる（Morph）。端末が覚える人はcookieで、表示の種類は人に依らないので、
        // 読み直さなくてよい。履歴は追加する（push）
        startTransition(() => {
          router.push(destination);
        });
        return;
      }
      setPin('');
      setError(
        response.status === 401
          ? PIN_WRONG_TEXT
          : response.status === 429
            ? PIN_WAIT_TEXT
            : VIEWER_FAILED_TEXT,
      );
    } catch {
      setPin('');
      setError(VIEWER_FAILED_TEXT);
    }
    setBusy(false);
  };

  if (target !== null) {
    return (
      <main className={styles.page}>
        <p className={styles.brand}>
          <AppIcon className={styles.brandIcon} />
          Mirune
        </p>
        <div className={styles.pinBox}>
          <Morph name={viewerMorphName(target.id)}>
            <ViewerAvatar name={target.name} color={target.color} locked />
          </Morph>
          <h1 className={styles.pinTitle}>{pinFaceTitle(target.name)}</h1>
          <p className={styles.pinLead}>{PIN_LEAD}</p>
          <PinInput
            value={pin}
            onChange={setPin}
            onComplete={(value) => {
              void choose(target, value);
            }}
            bad={error === PIN_WRONG_TEXT}
            disabled={busy}
            autoFocus
          />
          {error === null ? null : (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <button
            type="button"
            className={settings.button}
            onClick={() => {
              setTarget(null);
              setPin('');
              setError(null);
            }}
          >
            {PIN_BACK_LABEL}
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className={immersive ? `${styles.page} ${styles.immersive}` : styles.page}>
      <p className={styles.brand}>
        <AppIcon className={styles.brandIcon} />
        Mirune
      </p>
      <h1 className={styles.heading}>{VIEWER_PICK_TITLE}</h1>
      <div
        className={styles.people}
        onKeyDown={(event) => {
          const offset = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
          if (offset === 0) return;
          const at = buttons.current.findIndex((b) => b === document.activeElement);
          buttons.current[(at + offset + viewers.length) % viewers.length]?.focus();
        }}
      >
        {viewers.map((viewer, index) => (
          <button
            key={viewer.id}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            type="button"
            className={styles.person}
            style={{ '--n': index } as CSSProperties}
            disabled={busy}
            autoFocus={index === 0}
            {...(index === 0 ? { 'data-intro-focus': '' } : {})}
            onClick={() => {
              if (viewer.hasPin) {
                setTarget(viewer);
                setPin('');
                setError(null);
              } else {
                void choose(viewer);
              }
            }}
          >
            <Morph name={viewerMorphName(viewer.id)}>
              <ViewerAvatar name={viewer.name} color={viewer.color} locked={viewer.hasPin} />
            </Morph>
            <span>{viewer.name}</span>
          </button>
        ))}
      </div>
      {error === null ? null : (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </main>
  );
}
