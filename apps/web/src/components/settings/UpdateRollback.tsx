/**
 * 元のバージョンへの復元の確認。「Miruneの更新」（`/settings/update`）で使う。
 *
 * 復元できる記録（`release.rollback`）があるときのみ表示する。記録がデータベースを戻す必要があるとき（更新が
 * マイグレーションを適用していた）は、更新のあとの変更が失われることを表示し、確認のチェックがなければ開始できない。
 * 「変換中の番組の完了を待機せずに復元する」を選択すると、workerを置き換える前に変換の完了を待機しない（変換中の番組は
 * 最初から再実行する）。復元の確認では変換の状況を読まないため、チェックは常に表示する。
 * 開始すると`POST /api/settings/update/rollback`を頼み、作業の番号を呼び出し側に返す（進み具合は`UpdateProgress`）。
 * 全録には触れない。
 *
 * @see docs/design/release-update.md §7.6・§8.2
 * @module
 */

'use client';

import { useState } from 'react';
import type { UpdateRollbackState } from '@mirune/shared/domain';
import {
  CANCEL_LABEL,
  CONVERT_NO_WAIT_NOTE,
  ROLLBACK_CONFIRM_LABEL,
  ROLLBACK_KEEPS_RECORDINGS,
  ROLLBACK_LOST_TEXT,
  ROLLBACK_NO_WAIT_LABEL,
  ROLLBACK_REQUEST_FAILED,
  ROLLBACK_UNAVAILABLE_TEXT,
  START_ROLLBACK_LABEL,
  UPDATE_BUSY_TEXT,
  UPDATE_OPTIONS_LABEL,
  rollbackConfirmText,
  rollbackDatabaseText,
} from '../../lib/release-messages';
import { callApi } from '../setup/api';
import styles from './Settings.module.css';

/**
 * 復元を開始できるか
 *
 * @param state 復元の記録の要約
 * @param confirmed 確認のチェック
 * @returns 開始できればtrue（データベースを戻すときは確認のチェックが必須）
 */
export function canStartRollback(state: UpdateRollbackState, confirmed: boolean): boolean {
  return !state.databaseRestore || confirmed;
}

/** 復元の確認の表示（状態は呼び出し側が持つ） */
export function UpdateRollbackView({
  state,
  confirmed,
  waitConvert,
  busy,
  error,
  onConfirm,
  onWaitConvert,
  onStart,
  onCancel,
}: {
  /** 復元の記録の要約 */
  state: UpdateRollbackState;
  /** 確認のチェック */
  confirmed: boolean;
  /** 変換中の番組の完了を待機するか（チェックを外した状態がtrue） */
  waitConvert: boolean;
  /** 依頼の送信中 */
  busy: boolean;
  /** 依頼に失敗したときの文 */
  error: string | null;
  onConfirm: (confirmed: boolean) => void;
  onWaitConvert: (waitConvert: boolean) => void;
  onStart: () => void;
  onCancel: () => void;
}) {
  return (
    <div className={styles.wizard}>
      <p className={styles.strong}>{rollbackConfirmText(state.version)}</p>
      {state.databaseRestore ? (
        <>
          <p>{rollbackDatabaseText(state.backupAt)}</p>
          <p className={styles.notice} data-tone="warn">
            {ROLLBACK_LOST_TEXT}
          </p>
        </>
      ) : null}
      <p className={styles.cardNote}>{ROLLBACK_KEEPS_RECORDINGS}</p>
      {state.databaseRestore ? (
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => {
              onConfirm(e.target.checked);
            }}
          />
          <span>{ROLLBACK_CONFIRM_LABEL}</span>
        </label>
      ) : null}
      <details className={styles.details} open={!waitConvert}>
        <summary className={styles.summary}>{UPDATE_OPTIONS_LABEL}</summary>
        <div className={styles.detailsBody}>
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={!waitConvert}
              onChange={(e) => {
                onWaitConvert(!e.target.checked);
              }}
            />
            <span>{ROLLBACK_NO_WAIT_LABEL}</span>
          </label>
          {waitConvert ? null : <p className={styles.cardNote}>{CONVERT_NO_WAIT_NOTE}</p>}
        </div>
      </details>
      {error === null ? null : (
        <p className={styles.notice} data-tone="danger" role="alert">
          {error}
        </p>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={!canStartRollback(state, confirmed) || busy}
          aria-busy={busy}
          onClick={onStart}
        >
          {START_ROLLBACK_LABEL}
        </button>
        <button type="button" className={styles.button} onClick={onCancel}>
          {CANCEL_LABEL}
        </button>
      </div>
    </div>
  );
}

/**
 * 依頼が断られたときの文
 *
 * @param error 応答の`error`
 * @returns 表示の文
 */
function startErrorText(error: unknown): string {
  if (error === 'busy') return UPDATE_BUSY_TEXT;
  if (error === 'no_rollback') return ROLLBACK_UNAVAILABLE_TEXT;
  return ROLLBACK_REQUEST_FAILED;
}

/** 元のバージョンへの復元の確認。開始したら`onStarted`に作業の番号を渡す */
export function UpdateRollback({
  state,
  onStarted,
  onCancel,
}: {
  /** 復元の記録の要約 */
  state: UpdateRollbackState;
  onStarted: (taskId: number) => void;
  onCancel: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [waitConvert, setWaitConvert] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await callApi<{ taskId: number }>('POST', '/api/settings/update/rollback', {
        restoreDatabase: state.databaseRestore,
        waitConvert,
        ...(state.databaseRestore ? { databaseConfirmed: confirmed } : {}),
      });
      if (r.ok && r.body !== null) onStarted(r.body.taskId);
      else setError(startErrorText((r.body as { error?: unknown } | null)?.error));
    } catch {
      setError(ROLLBACK_REQUEST_FAILED);
    } finally {
      setBusy(false);
    }
  };

  return (
    <UpdateRollbackView
      state={state}
      confirmed={confirmed}
      waitConvert={waitConvert}
      busy={busy}
      error={error}
      onConfirm={setConfirmed}
      onWaitConvert={setWaitConvert}
      onStart={() => void start()}
      onCancel={onCancel}
    />
  );
}
