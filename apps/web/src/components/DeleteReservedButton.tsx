/**
 * 予約で録った番組の「削除する」ボタン。番組の詳細と録画一覧で使う。
 *
 * `DELETE /api/programs/{programId}/recordings`を呼ぶ。確認のダイアログを出してから実行する。
 *
 * @see docs/design/reservation.md §6.2.1
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { createPortal } from 'react-dom';
import {
  DELETE_RESERVED_ACCEPTED,
  DELETE_RESERVED_BUTTON,
  DELETE_RESERVED_CANCEL,
  DELETE_RESERVED_CONFIRM,
  DELETE_RESERVED_TITLE,
  DELETE_RESERVED_WORKING,
  deleteReservedLines,
  deleteReservedMessageFor,
} from '../lib/delete-reserved-messages';
import { useCloseDetail } from './GuideDetailClose';
import { ConfirmDialog } from './settings/ConfirmDialog';
import keepStyles from './KeepButton.module.css';
import styles from './DeleteReservedButton.module.css';

/** 削除のあと、画面をどうするか */
export type AfterDelete =
  /** 画面のデータを読み直す（一覧から消える） */
  | { kind: 'refresh' }
  /** 番組の詳細（カード）を閉じて読み直す */
  | { kind: 'close-detail' }
  /** 別の画面（録画一覧など）へ戻る */
  | { kind: 'go'; href: string };

/**
 * 「削除する」（予約で録った番組だけ）。DR（放送画質）も変換済みもまとめて消す、
 * 取り消せない操作なので、確認の枠を出す。残している番組は、残すのもやめることを添える。
 * 削除は録画サーバーが行い、APIは終わるまで少し待って答える（待ち切れなければ「受け付けた」と案内する）。
 * 見た目は「残す」と同じ枠の、目立たない副ボタン。
 */
export function DeleteReservedButton({
  programId,
  kept,
  after,
}: {
  /** 削除する番組のid */
  programId: number;
  /** 残している番組。確認の文に「残すのもやめます」を足す */
  kept: boolean;
  /** 削除のあとの画面の扱い */
  after: AfterDelete;
}) {
  const router = useRouter();
  const closeDetail = useCloseDetail();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const working = busy || refreshing;

  const finish = () => {
    startRefresh(() => {
      if (after.kind === 'go') router.push(after.href);
      else {
        if (after.kind === 'close-detail') closeDetail();
        router.refresh();
      }
    });
  };

  const run = async () => {
    setConfirming(false);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(`/api/programs/${programId}/recordings`, { method: 'DELETE' });
      if (response.status === 202) {
        setNotice(DELETE_RESERVED_ACCEPTED);
        finish();
        return;
      }
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(deleteReservedMessageFor(body?.error));
        // すでに消えていた番組は、画面を読み直して一覧から外す
        if (response.status === 404) finish();
        return;
      }
      finish();
    } catch {
      setError(deleteReservedMessageFor(undefined));
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className={keepStyles.wrap}>
      <button
        type="button"
        className={`${keepStyles.button} ${styles.button}`}
        disabled={working}
        aria-busy={working}
        onClick={() => {
          setConfirming(true);
        }}
      >
        {working ? DELETE_RESERVED_WORKING : DELETE_RESERVED_BUTTON}
      </button>
      {error === null ? null : (
        <span role="alert" className={keepStyles.error}>
          {error}
        </span>
      )}
      {notice === null ? null : (
        <span role="status" className={keepStyles.notice}>
          {notice}
        </span>
      )}
      {confirming
        ? createPortal(
            <ConfirmDialog
              open
              danger
              title={DELETE_RESERVED_TITLE}
              lines={deleteReservedLines(kept)}
              confirmLabel={DELETE_RESERVED_CONFIRM}
              cancelLabel={DELETE_RESERVED_CANCEL}
              onConfirm={() => {
                void run();
              }}
              onCancel={() => {
                setConfirming(false);
              }}
            />,
            document.body,
          )
        : null}
    </span>
  );
}
