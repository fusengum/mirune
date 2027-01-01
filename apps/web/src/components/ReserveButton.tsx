/**
 * 「予約する」「予約を取り消す」のボタン。番組の詳細・検索・おすすめなどで使用する。
 * `POST /api/reservations`と`DELETE /api/reservations/{id}`を呼ぶ。
 *
 * @see docs/design/reservation.md §8.1
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { armPop } from '../lib/pop';
import styles from './KeepButton.module.css';
import { useInlineConfirmFocus } from './useRestoreFocus';
import {
  CONFLICT_CANCEL_BUTTON,
  CONFLICT_FORCE_BUTTON,
  CONFLICT_NOTE,
  RESERVE_BUTTON,
  RESERVE_CANCEL_BUTTON,
  RESERVE_CANCEL_RECORDING_CONFIRM,
  RESERVE_CANCEL_WORKING,
  RESERVE_WORKING,
  conflictConfirmText,
  reservationMessageFor,
  reservedNotice,
} from '../lib/reservation-messages';

/**
 * 「予約する」「予約を取り消す」（docs/design/reservation.md §8.1）。予約はこのMiruneでひとつ。
 * 押すとサーバーに頼み、できたら画面のデータを読み直す（表示と文が変わる）。全録している局の番組は、放送後に自動で残す
 * 予約になるので、押したあとにその旨を案内する。
 * チューナーが足りない見込み（409 conflict）なら、重なる予約を示して確認し、「それでも予約する」でforce付きで登録する（docs/design/reservation.md §5.2）。
 * 番組を選んだ時点で足りないと分かっているとき（`prechecked`。注意の表示は`ReserveWarning`が出す）は、確認を挟まずに
 * force付きで登録する。予約できない理由（`blocked`）があれば、ボタンの代わりに理由を出す（docs/design/guide.md §10.2）。
 * 録画中の予約を取り消すときだけ確認を出す（録れた分は残る）。見た目は「残す」と同じ枠のボタン
 */
export function ReserveButton({
  programId,
  reservation,
  canReserve,
  compact = false,
  prechecked = false,
  blocked = null,
  subject,
}: {
  /** 番組のid */
  programId: number;
  /** 有効な予約（取り消せる）。なければnull */
  reservation: { id: number; status: string } | null;
  /** 予約できる番組か。falseで予約がなければ何も出さない */
  canReserve: boolean;
  /** 一覧の行などで使う小さいボタン */
  compact?: boolean;
  /** 押す前にチューナーが足りない見込みを知らせてある（確認を挟まない） */
  prechecked?: boolean;
  /** 予約できない理由（APIのエラーのコード）。あればボタンを出さない */
  blocked?: string | null;
  /** 番組名。同じ名前のボタンが並ぶ一覧で、取り消しの読み上げの名前に添える（見た目は変えない） */
  subject?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** 出している確認。cancelは録画中の取り消し、conflictはチューナー不足のまま予約するか */
  const [confirming, setConfirming] = useState<
    { kind: 'cancel' } | { kind: 'conflict'; text: string } | null
  >(null);
  const working = busy || refreshing;
  const { decline: declineRef, main: mainRef } = useInlineConfirmFocus(confirming !== null);

  const reserve = async (force: boolean) => {
    // 予約のマーカーが現れたときに弾ませる（イマーシブ。lib/pop.ts）
    armPop();
    setConfirming(null);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch('/api/reservations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(force ? { programId, force: true } : { programId }),
      });
      const body = (await response.json().catch(() => null)) as {
        error?: string;
        conflicts?: { programName: string; startAt: string }[];
        mode?: 'tuner' | 'timeshift';
        startAt?: string;
        conflict?: boolean;
      } | null;
      if (response.status === 409 && body?.error === 'conflict') {
        setConfirming({
          kind: 'conflict',
          text: conflictConfirmText(
            (body.conflicts ?? []).map((c) => ({
              programName: c.programName,
              startAt: new Date(c.startAt),
            })),
          ),
        });
        return;
      }
      if (!response.ok) {
        setError(reservationMessageFor(body?.error));
        return;
      }
      if (body?.mode !== undefined && body.startAt !== undefined) {
        const text = reservedNotice(body.mode, new Date(body.startAt));
        setNotice(body.conflict === true ? `${text}${CONFLICT_NOTE}` : text);
      }
      startRefresh(() => {
        router.refresh();
      });
    } catch {
      setError(reservationMessageFor(undefined));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (reservation === null) return;
    setConfirming(null);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(`/api/reservations/${reservation.id}`, { method: 'DELETE' });
      if (!response.ok && response.status !== 409) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(reservationMessageFor(body?.error));
        return;
      }
      startRefresh(() => {
        router.refresh();
      });
    } catch {
      setError(reservationMessageFor(undefined));
    } finally {
      setBusy(false);
    }
  };

  if (reservation === null && !canReserve) return null;
  if (reservation === null && blocked !== null) {
    return (
      <span className={styles.wrap}>
        <span role="note" className={styles.notice}>
          {reservationMessageFor(blocked)}
        </span>
      </span>
    );
  }

  if (confirming !== null) {
    const isCancel = confirming.kind === 'cancel';
    return (
      <span
        className={styles.wrap}
        role="alertdialog"
        aria-label={isCancel ? '予約を取り消す確認' : 'チューナー不足の確認'}
      >
        <span className={isCancel ? styles.confirmText : styles.warn}>
          {isCancel ? RESERVE_CANCEL_RECORDING_CONFIRM : confirming.text}
        </span>
        <span className={styles.confirmButtons}>
          <button
            type="button"
            className={`${styles.button} ${compact ? styles.compact : ''}`}
            onClick={() => {
              if (isCancel) void cancel();
              else void reserve(true);
            }}
          >
            {isCancel ? 'はい' : CONFLICT_FORCE_BUTTON}
          </button>
          <button
            ref={declineRef}
            type="button"
            className={`${styles.button} ${compact ? styles.compact : ''}`}
            onClick={() => {
              setConfirming(null);
            }}
          >
            {isCancel ? 'いいえ' : CONFLICT_CANCEL_BUTTON}
          </button>
        </span>
      </span>
    );
  }

  const label =
    reservation === null
      ? working
        ? RESERVE_WORKING
        : RESERVE_BUTTON
      : working
        ? RESERVE_CANCEL_WORKING
        : RESERVE_CANCEL_BUTTON;
  return (
    <span className={styles.wrap}>
      <button
        ref={mainRef}
        type="button"
        className={`${styles.button} ${compact ? styles.compact : ''}`}
        {...(subject !== undefined && reservation !== null
          ? { 'aria-label': `${subject}の${label}` }
          : {})}
        disabled={working}
        aria-busy={working}
        data-reserve={working ? 'busy' : reservation === null ? 'idle' : 'done'}
        onClick={() => {
          if (reservation === null) void reserve(prechecked);
          else if (reservation.status === 'recording') setConfirming({ kind: 'cancel' });
          else void cancel();
        }}
      >
        {/* イマーシブのマーク：受付中は回り、取り消せる状態はチェックが描かれる（KeepButton.module.cssが、ほかの表示では隠す） */}
        <span className={styles.spinner} aria-hidden="true" />
        <svg className={styles.reserveCheck} viewBox="0 0 24 24" aria-hidden="true">
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
        {label}
      </button>
      {error === null ? null : (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
      {notice === null ? null : (
        <span role="status" className={styles.notice} data-toast="" data-tone="ok">
          {notice}
        </span>
      )}
    </span>
  );
}
