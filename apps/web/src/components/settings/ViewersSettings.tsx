/**
 * 設定の「ユーザーの管理」（管理者のみ）。
 *
 * ユーザーの追加・変更・削除をユーザーのAPIへ送る。
 *
 * @see docs/design/users.md §13
 * @module
 */

'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MAX_VIEWERS } from '@mirune/shared/domain';
import {
  DELETE_ALL_TEXT,
  DELETE_ALL_TITLE,
  DELETE_MOVE_TEXT,
  DELETE_MOVE_TITLE,
  VIEWERS_LIMIT_NOTE,
  VIEWERS_LIST_TITLE,
  VIEWERS_PIN_NOTE,
  VIEWER_ADD_BUTTON,
  VIEWER_DELETE_CONFIRM_LABEL,
  VIEWER_DELETE_FAILED_TEXT,
  VIEWER_DELETE_LABEL,
  VIEWER_DELETE_LAST_TEXT,
  VIEWER_ADD_LABEL,
  VIEWER_ADD_TITLE,
  VIEWER_CANCEL_LABEL,
  VIEWER_CHANGE_LABEL,
  VIEWER_EDIT_TITLE,
  VIEWER_FAILED_TEXT,
  VIEWER_HERE_LABEL,
  VIEWER_PIN_SET_LABEL,
  ROLE_ADMIN_BADGE,
  VIEWER_SETTINGS_LINK,
  roleFailureText,
  VIEWER_SAVE_LABEL,
  deleteExpiredText,
  deleteLead,
  deleteRecordsTitle,
  deleteTitle,
  viewerRecordsText,
  pinFailureText,
  viewerNameProblemText,
} from '../../lib/viewer-messages';
import type { ViewerInfo } from '../../lib/viewers';
import { Sheet } from '../viewers/Sheet';
import { ViewerAvatar } from '../viewers/ViewerAvatar';
import { ViewerFormSheet, type ViewerFormValue } from '../viewers/ViewerForm';
import viewerStyles from '../viewers/Viewers.module.css';
import dialogStyles from './ConfirmDialog.module.css';
import styles from './Settings.module.css';

/** ユーザーの管理の一覧の1行（ユーザーの情報に、削除前の確認に使う件数を加えたもの） */
export interface ViewerRowInfo extends ViewerInfo {
  /** 残した番組の数（消す前に何が残っているかを確認できるように） */
  keptCount: number;
  /** そのうち、ほかの誰も残していなくて保持期間を過ぎている番組の数（一緒に消すと、次の自動削除で消える） */
  keptExpired: number;
  /** キャプチャの数 */
  captureCount: number;
}

/** 開いているダイアログ */
type Dialog =
  | { kind: 'add' }
  | { kind: 'edit'; viewer: ViewerRowInfo }
  | { kind: 'delete'; viewer: ViewerRowInfo };

/**
 * 設定「ユーザーの管理」を表示する（管理者のみ。docs/design/users.md §13・§14）。一覧、追加、変更（名前・色・管理者の指定・PINの解除）、削除。
 * 自分の行は、名前・色・PINを変える「個人設定」へのリンクにする（自分のPINは本人の画面で確かめて変える）
 */
export function ViewersSettings({
  viewers,
  currentId,
  openAdd = false,
}: {
  /** 全ユーザー */
  viewers: readonly ViewerRowInfo[];
  /** いま選択しているユーザーのid。未選択ならnull */
  currentId: number | null;
  /** trueなら、最初から追加のダイアログを開く。既定はfalse */
  openAdd?: boolean;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<Dialog | null>(openAdd ? { kind: 'add' } : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [how, setHow] = useState<'move' | 'delete'>('move');
  const full = viewers.length >= MAX_VIEWERS;

  const close = () => {
    setDialog(null);
    setError(null);
  };

  /**
   * 名前の問題（400・409）を文にする。
   *
   * @param response 失敗した応答
   * @returns 画面に出す文
   */
  const failureText = async (response: Response): Promise<string> => {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    const problem = body?.error;
    if (
      problem === 'empty' ||
      problem === 'too_long' ||
      problem === 'duplicate' ||
      problem === 'limit'
    ) {
      return viewerNameProblemText(problem);
    }
    return roleFailureText(problem) ?? pinFailureText(response.status) ?? VIEWER_FAILED_TEXT;
  };

  const send = async (url: string, method: 'POST' | 'PATCH', body: unknown): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (response.ok) {
        close();
        router.refresh();
        setBusy(false);
        return true;
      }
      setError(await failureText(response));
    } catch {
      setError(VIEWER_FAILED_TEXT);
    }
    setBusy(false);
    return false;
  };

  const submitDelete = async (viewer: ViewerRowInfo) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/viewers/${viewer.id}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          how: viewer.keptCount + viewer.captureCount > 0 ? how : 'move',
        }),
      });
      if (response.ok) {
        close();
        // この端末で選んでいた人なら、覚えは消えている。選ぶ画面（残りが1人ならその人のホーム）へ移る
        if (viewer.id === currentId) router.push('/');
        router.refresh();
        setBusy(false);
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: string } | null;
      setError(
        body?.error === 'last'
          ? VIEWER_DELETE_LAST_TEXT
          : (roleFailureText(body?.error) ?? VIEWER_DELETE_FAILED_TEXT),
      );
    } catch {
      setError(VIEWER_DELETE_FAILED_TEXT);
    }
    setBusy(false);
  };

  const submitAdd = (value: ViewerFormValue) =>
    send('/api/viewers', 'POST', {
      name: value.name,
      color: value.color,
      pin: value.pin ?? null,
      role: value.admin ? 'admin' : 'standard',
    });

  const submitEdit = (viewer: ViewerRowInfo, value: ViewerFormValue) =>
    send(`/api/viewers/${viewer.id}`, 'PATCH', {
      name: value.name,
      color: value.color,
      role: value.admin ? 'admin' : 'standard',
      ...(value.pin === undefined ? {} : { pin: value.pin }),
    });

  return (
    <>
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>{VIEWERS_LIST_TITLE}</h2>
        <div>
          {viewers.map((viewer) => (
            <div key={viewer.id} className={viewerStyles.row}>
              <ViewerAvatar name={viewer.name} color={viewer.color} locked={viewer.hasPin} />
              <span className={viewerStyles.rowText}>
                <span className={viewerStyles.rowName}>
                  {viewer.name}
                  {viewer.id === currentId ? (
                    <span className={viewerStyles.badge}>{VIEWER_HERE_LABEL}</span>
                  ) : null}
                  {viewer.isAdmin ? (
                    <span className={viewerStyles.badge}>{ROLE_ADMIN_BADGE}</span>
                  ) : null}
                  {viewer.hasPin ? (
                    <span className={viewerStyles.badge}>{VIEWER_PIN_SET_LABEL}</span>
                  ) : null}
                </span>
                <span className={viewerStyles.rowMeta}>
                  {viewerRecordsText(viewer.keptCount, viewer.captureCount)}
                </span>
              </span>
              {viewer.id === currentId ? (
                <Link href="/user" className={styles.button}>
                  {VIEWER_SETTINGS_LINK}
                </Link>
              ) : (
                <button
                  type="button"
                  className={styles.button}
                  onClick={() => {
                    setError(null);
                    setDialog({ kind: 'edit', viewer });
                  }}
                >
                  {VIEWER_CHANGE_LABEL}
                </button>
              )}
            </div>
          ))}
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={full}
            onClick={() => {
              setError(null);
              setDialog({ kind: 'add' });
            }}
          >
            {VIEWER_ADD_LABEL}
          </button>
          {full ? <span className={styles.cardNote}>{VIEWERS_LIMIT_NOTE}</span> : null}
        </div>
        <p className={styles.cardNote}>{VIEWERS_PIN_NOTE}</p>
      </section>

      {dialog?.kind === 'add' ? (
        <ViewerFormSheet
          title={VIEWER_ADD_TITLE}
          onClose={close}
          mode="admin"
          isNew
          initial={{ name: '', color: 'blue', hasPin: false }}
          submitLabel={VIEWER_ADD_BUTTON}
          error={error}
          busy={busy}
          onSubmit={(value) => {
            void submitAdd(value);
          }}
        />
      ) : null}
      {dialog?.kind === 'edit' ? (
        <ViewerFormSheet
          title={VIEWER_EDIT_TITLE}
          onClose={close}
          mode="admin"
          initial={{
            name: dialog.viewer.name,
            color: dialog.viewer.color,
            hasPin: dialog.viewer.hasPin,
            isAdmin: dialog.viewer.isAdmin,
          }}
          submitLabel={VIEWER_SAVE_LABEL}
          error={error}
          busy={busy}
          onSubmit={(value) => {
            void submitEdit(dialog.viewer, value);
          }}
          extra={
            <div className={viewerStyles.deleteRow}>
              <button
                type="button"
                className={`${styles.button} ${styles.dangerButton}`}
                disabled={busy || viewers.length <= 1}
                onClick={() => {
                  setError(null);
                  setHow('move');
                  setDialog({ kind: 'delete', viewer: dialog.viewer });
                }}
              >
                {VIEWER_DELETE_LABEL}
              </button>
              {viewers.length <= 1 ? (
                <small className={viewerStyles.hint}>{VIEWER_DELETE_LAST_TEXT}</small>
              ) : null}
            </div>
          }
        />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <Sheet title={deleteTitle(dialog.viewer.name)} onClose={close} busy={busy}>
          <p className={dialogStyles.line}>{deleteLead(dialog.viewer.name)}</p>
          {dialog.viewer.keptCount + dialog.viewer.captureCount > 0 ? (
            <fieldset className={viewerStyles.deleteRow} disabled={busy}>
              <legend className={dialogStyles.line}>
                <b>
                  {deleteRecordsTitle(
                    dialog.viewer.name,
                    dialog.viewer.keptCount,
                    dialog.viewer.captureCount,
                  )}
                </b>
              </legend>
              {(
                [
                  ['move', DELETE_MOVE_TITLE, DELETE_MOVE_TEXT],
                  ['delete', DELETE_ALL_TITLE, DELETE_ALL_TEXT],
                ] as const
              ).map(([value, title, text]) => (
                <label key={value} className={viewerStyles.option}>
                  <input
                    type="radio"
                    name="viewer-delete-how"
                    checked={how === value}
                    onChange={() => {
                      setHow(value);
                    }}
                  />
                  <span className={viewerStyles.optionText}>
                    <span className={viewerStyles.optionTitle}>{title}</span>
                    {text}
                    {value === 'delete' && dialog.viewer.keptExpired > 0
                      ? deleteExpiredText(dialog.viewer.keptExpired)
                      : null}
                  </span>
                </label>
              ))}
            </fieldset>
          ) : null}
          {error === null ? null : (
            <p className={viewerStyles.error} role="alert">
              {error}
            </p>
          )}
          <div className={viewerStyles.actions}>
            <button type="button" className={styles.button} disabled={busy} onClick={close}>
              {VIEWER_CANCEL_LABEL}
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.dangerButton}`}
              disabled={busy}
              onClick={() => {
                void submitDelete(dialog.viewer);
              }}
            >
              {VIEWER_DELETE_CONFIRM_LABEL}
            </button>
          </div>
        </Sheet>
      ) : null}
    </>
  );
}
