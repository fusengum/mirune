/**
 * 「毎回予約」と「毎回予約をやめる」のボタン。番組の詳細・検索の結果・予約の一覧で使う。
 *
 * `PUT`・`DELETE /api/programs/{programId}/always-reserve`、`POST /api/reservations/rules`、
 * `DELETE /api/reservations/rules/{id}`を呼ぶ。外すときは確認のダイアログを出す。
 *
 * @see docs/design/reservation.md §4
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { createPortal } from 'react-dom';
import { ConfirmDialog } from './settings/ConfirmDialog';
import styles from './KeepButton.module.css';
import {
  ALWAYS_RESERVE_OFF,
  ALWAYS_RESERVE_OFF_CANCEL,
  ALWAYS_RESERVE_OFF_LINES,
  ALWAYS_RESERVE_OFF_TITLE,
  ALWAYS_RESERVE_ON,
  KEYWORD_RULE_BUTTON,
  KEYWORD_RULE_CREATED_NOTE,
  KEYWORD_RULE_OFF,
  KEYWORD_RULE_OFF_LINES,
  alwaysReserveMessageFor,
} from '../lib/reservation-messages';

/**
 * 毎回予約の付け外し（docs/design/reservation.md §4）。規則はこのMiruneでひとつ。
 * - 番組から（`programId`）：そのシリーズの新しい回を毎回予約する。全録していない局でのみ出す（全録の局は「毎回残す」）
 * - 検索の条件から（`keyword`）：語・局・ジャンルに当たる番組を毎回予約する
 * - 規則の番号から（`ruleId`）：一覧の「毎回予約をやめる」
 * 外しても、録画中・録画済みの番組はそのまま残り、まだ始まっていない予約は取り消される
 */
export function AlwaysReserveButton({
  target,
  enabled,
  ruleId = null,
  compact = false,
}: {
  /** 操作の対象。番組から、検索の条件から、規則の番号からのいずれか */
  target:
    | { programId: number }
    | { keyword: string; channelId: number | null; genreLv1: number | null }
    | { ruleId: number };
  /** いま毎回予約が付いているか */
  enabled: boolean;
  /** 付いている規則の番号（やめるときに使う）。番組から外すときは要らない */
  ruleId?: number | null;
  /** 一覧の行に収まる小さいボタンにする */
  compact?: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const working = busy || refreshing;
  const keyword = 'keyword' in target;

  const request = async (): Promise<Response> => {
    if ('programId' in target) {
      return fetch(`/api/programs/${target.programId}/always-reserve`, {
        method: enabled ? 'DELETE' : 'PUT',
      });
    }
    if (enabled) {
      const id = 'ruleId' in target ? target.ruleId : ruleId;
      return fetch(`/api/reservations/rules/${id ?? 0}`, { method: 'DELETE' });
    }
    if ('ruleId' in target) throw new Error('規則の番号からは付けられない');
    return fetch('/api/reservations/rules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(target),
    });
  };

  const toggle = async () => {
    setConfirming(false);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await request();
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(alwaysReserveMessageFor(body?.error));
        return;
      }
      if (!enabled && keyword) setNotice(KEYWORD_RULE_CREATED_NOTE);
      startRefresh(() => {
        router.refresh();
      });
    } catch {
      setError(alwaysReserveMessageFor(undefined));
    } finally {
      setBusy(false);
    }
  };

  const label = keyword
    ? enabled
      ? KEYWORD_RULE_OFF
      : KEYWORD_RULE_BUTTON
    : enabled
      ? ALWAYS_RESERVE_OFF
      : ALWAYS_RESERVE_ON;
  return (
    <span className={styles.wrap}>
      <button
        type="button"
        className={`${styles.button} ${compact ? styles.compact : ''}`}
        disabled={working}
        aria-busy={working}
        aria-pressed={enabled}
        onClick={() => {
          if (enabled) setConfirming(true);
          else void toggle();
        }}
      >
        {label}
      </button>
      {error === null ? null : (
        <span role="alert" className={styles.error}>
          {error}
        </span>
      )}
      {notice === null ? null : (
        <span role="status" className={styles.notice}>
          {notice}
        </span>
      )}
      {confirming
        ? createPortal(
            <ConfirmDialog
              open
              danger
              title={ALWAYS_RESERVE_OFF_TITLE}
              lines={keyword ? KEYWORD_RULE_OFF_LINES : ALWAYS_RESERVE_OFF_LINES}
              confirmLabel={label}
              cancelLabel={ALWAYS_RESERVE_OFF_CANCEL}
              onConfirm={() => {
                void toggle();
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
