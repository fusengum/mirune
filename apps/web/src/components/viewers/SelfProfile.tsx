/**
 * 個人設定（`/user`）の先頭にある、自分の名前・色・PINの表示と変更。
 *
 * @see docs/design/users.md §21
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  PIN_LEAD,
  ROLE_ADMIN_BADGE,
  ROLE_STANDARD_BADGE,
  USER_PIN_SETUP_TEXT,
  USER_PROFILE_NOTE,
  VIEWER_CANCEL_LABEL,
  VIEWER_CHANGE_LABEL,
  VIEWER_EDIT_TITLE,
  VIEWER_FAILED_TEXT,
  VIEWER_PIN_SET_LABEL,
  VIEWER_SAVE_LABEL,
  pinFailureText,
  pinFaceTitle,
  pinGateLead,
  roleFailureText,
  viewerNameProblemText,
} from '../../lib/viewer-messages';
import type { ViewerInfo } from '../../lib/viewers';
import settings from '../settings/Settings.module.css';
import { PinInput } from './PinInput';
import { Sheet } from './Sheet';
import { ViewerAvatar } from './ViewerAvatar';
import { ViewerFormSheet, type ViewerFormValue } from './ViewerForm';
import styles from './Viewers.module.css';

/** 開いている面。gate：変更の前のPINの確認、edit：名前・色・PINの変更 */
type Dialog = { kind: 'gate' } | { kind: 'edit'; currentPin: string | undefined };

/**
 * 「個人設定」の先頭：自分の名前・色・PIN（docs/design/users.md §21）。PINのある人は、変更の前にPINを確かめる。
 * 管理者でPINのまだない人（移行の直後）には、PINの設定の面を最初から開く
 */
export function SelfProfile({
  viewer,
  needsPin,
}: {
  /** 今のユーザー */
  viewer: ViewerInfo;
  /** 管理者でPINがまだない（PINの設定を求める） */
  needsPin: boolean;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<Dialog | null>(
    needsPin ? { kind: 'edit', currentPin: undefined } : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pin, setPin] = useState('');

  const close = () => {
    setDialog(null);
    setError(null);
    setPin('');
  };

  const verify = async (value: string) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/viewers/${viewer.id}/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pin: value }),
      });
      if (response.ok) {
        setPin('');
        setDialog({ kind: 'edit', currentPin: value });
      } else {
        setPin('');
        setError(pinFailureText(response.status) ?? VIEWER_FAILED_TEXT);
      }
    } catch {
      setPin('');
      setError(VIEWER_FAILED_TEXT);
    }
    setBusy(false);
  };

  const save = async (currentPin: string | undefined, value: ViewerFormValue) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/viewers/${viewer.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: value.name,
          color: value.color,
          ...(value.pin === undefined ? {} : { pin: value.pin }),
          ...(currentPin === undefined ? {} : { currentPin }),
        }),
      });
      if (response.ok) {
        close();
        router.refresh();
        setBusy(false);
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      const problem = body?.error;
      setError(
        problem === 'empty' || problem === 'too_long' || problem === 'duplicate'
          ? viewerNameProblemText(problem)
          : (roleFailureText(problem) ?? pinFailureText(response.status) ?? VIEWER_FAILED_TEXT),
      );
    } catch {
      setError(VIEWER_FAILED_TEXT);
    }
    setBusy(false);
  };

  return (
    <>
      <div className={styles.row}>
        <ViewerAvatar name={viewer.name} color={viewer.color} locked={viewer.hasPin} />
        <span className={styles.rowText}>
          <span className={styles.rowName}>
            {viewer.name}
            <span className={styles.badge}>
              {viewer.isAdmin ? ROLE_ADMIN_BADGE : ROLE_STANDARD_BADGE}
            </span>
            {viewer.hasPin ? <span className={styles.badge}>{VIEWER_PIN_SET_LABEL}</span> : null}
          </span>
          <span className={styles.rowMeta}>{USER_PROFILE_NOTE}</span>
        </span>
        <button
          type="button"
          className={settings.button}
          onClick={() => {
            setError(null);
            setPin('');
            setDialog(viewer.hasPin ? { kind: 'gate' } : { kind: 'edit', currentPin: undefined });
          }}
        >
          {VIEWER_CHANGE_LABEL}
        </button>
      </div>
      {needsPin ? (
        <p className={settings.notice} data-tone="warn" role="note">
          {USER_PIN_SETUP_TEXT}
        </p>
      ) : null}
      {dialog?.kind === 'gate' ? (
        <Sheet title={pinFaceTitle(viewer.name)} onClose={close} busy={busy}>
          <p>{pinGateLead('変更', viewer.name)}</p>
          <p>{PIN_LEAD}</p>
          <PinInput
            value={pin}
            onChange={setPin}
            onComplete={(value) => {
              void verify(value);
            }}
            bad={error !== null}
            disabled={busy}
            autoFocus
          />
          {error === null ? null : (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <div className={styles.actions}>
            <button type="button" className={settings.button} onClick={close}>
              {VIEWER_CANCEL_LABEL}
            </button>
          </div>
        </Sheet>
      ) : null}
      {dialog?.kind === 'edit' ? (
        <ViewerFormSheet
          title={VIEWER_EDIT_TITLE}
          onClose={close}
          initial={{
            name: viewer.name,
            color: viewer.color,
            hasPin: viewer.hasPin,
            isAdmin: viewer.isAdmin,
          }}
          submitLabel={VIEWER_SAVE_LABEL}
          error={error}
          busy={busy}
          onSubmit={(value) => {
            void save(dialog.currentPin, value);
          }}
        />
      ) : null}
    </>
  );
}
