/**
 * 「処理の状況」の変換の操作（変換の取り消し、取り消した変換を始める）のコンテキストとボタン。設定の「処理の状況」で使用する。
 *
 * @module
 */
'use client';

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import {
  CONVERT_CANCEL_ABORT_LABEL,
  CONVERT_CANCEL_ALREADY_TEXT,
  CONVERT_CANCEL_BUSY_LABEL,
  CONVERT_CANCEL_CONFIRM_LABEL,
  CONVERT_CANCEL_DIALOG_TITLE,
  CONVERT_CANCEL_DONE_TEXT,
  CONVERT_CANCEL_FAILED_TEXT,
  CONVERT_CANCEL_LABEL,
  CONVERT_CANCEL_NOT_CANCELLABLE_TEXT,
  CONVERT_RESTART_ALREADY_TEXT,
  CONVERT_RESTART_BUSY_LABEL,
  CONVERT_RESTART_FAILED_TEXT,
  CONVERT_RESTART_GONE_TEXT,
  CONVERT_RESTART_LABEL,
  CONVERT_RESTART_NOT_CANCELLED_TEXT,
  CONVERT_RESTART_STARTED_TEXT,
} from '../../lib/convert-status-messages';
import { CONVERT_UNUSED_TEXT } from '../../lib/processing-status-messages';
import { ConfirmDialog } from './ConfirmDialog';
import local from './ProcessingStatus.module.css';
import styles from './Settings.module.css';

/** 取り消しの確認を出す対象 */
interface CancelTarget {
  /** 対象の録画ID */
  mediaId: number;
  /** 確認の文（1行ずつ。サーバーで組んで渡す） */
  lines: readonly string[];
}

/** ボタンから呼べる操作 */
interface Actions {
  /** 実行中の録画ID。なければnull */
  busyId: number | null;
  /** 取り消しの確認を出す */
  askCancel: (target: CancelTarget) => void;
  /** 取り消した変換を始め直す */
  restart: (mediaId: number) => void;
}

const ActionsContext = createContext<Actions | null>(null);

function useActions(): Actions {
  const actions = useContext(ActionsContext);
  if (actions === null) throw new Error('ConvertActionsProviderの中で使う');
  return actions;
}

/**
 * 「処理の状況」の変換の操作（変換の取り消し、取り消した変換を始める）の受け皿。ボタンから受けた操作を依頼し、結果を知らせる。
 * 結果の文は、押した番組の行が状況の取り直しで消えても残るよう、ここにまとめて出す。
 * 取り消しは確認を挟む。
 */
export function ConvertActionsProvider({
  children,
  onChanged,
}: {
  /** ボタンを置く部分 */
  children: ReactNode;
  /** 取り消し・始め直しのあと、画面の状況を取り直すのに呼ぶ（画面は読み直さない） */
  onChanged: () => void;
}) {
  const [target, setTarget] = useState<CancelTarget | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  const post = useCallback(
    async (
      url: string,
    ): Promise<{ ok: boolean; body: Record<string, unknown>; status: number }> => {
      const response = await fetch(url, { method: 'POST' });
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: response.ok, body, status: response.status };
    },
    [],
  );

  const cancel = async (mediaId: number) => {
    setTarget(null);
    setBusyId(mediaId);
    setResult(null);
    try {
      const response = await post(`/api/convert/${mediaId}/cancel`);
      if (response.ok) {
        setResult({
          tone: 'ok',
          text:
            response.body.cancelled === false
              ? CONVERT_CANCEL_ALREADY_TEXT
              : CONVERT_CANCEL_DONE_TEXT,
        });
      } else {
        setResult({
          tone: 'danger',
          text:
            response.body.error === 'not_cancellable'
              ? CONVERT_CANCEL_NOT_CANCELLABLE_TEXT
              : CONVERT_CANCEL_FAILED_TEXT,
        });
      }
      onChanged();
    } catch {
      setResult({ tone: 'danger', text: CONVERT_CANCEL_FAILED_TEXT });
    } finally {
      setBusyId(null);
    }
  };

  const restart = useCallback(
    (mediaId: number) => {
      void (async () => {
        setBusyId(mediaId);
        setResult(null);
        try {
          const response = await post(`/api/convert/${mediaId}/restart`);
          if (response.ok) {
            setResult({
              tone: 'ok',
              text:
                response.body.requeued === false
                  ? CONVERT_RESTART_ALREADY_TEXT
                  : CONVERT_RESTART_STARTED_TEXT,
            });
          } else {
            setResult({
              tone: 'danger',
              text:
                response.body.error === 'gone'
                  ? CONVERT_RESTART_GONE_TEXT
                  : response.body.error === 'not_cancelled'
                    ? CONVERT_RESTART_NOT_CANCELLED_TEXT
                    : response.body.error === 'dr_store'
                      ? CONVERT_UNUSED_TEXT
                      : CONVERT_RESTART_FAILED_TEXT,
            });
          }
          onChanged();
        } catch {
          setResult({ tone: 'danger', text: CONVERT_RESTART_FAILED_TEXT });
        } finally {
          setBusyId(null);
        }
      })();
    },
    [post, onChanged],
  );

  const actions = useMemo<Actions>(
    () => ({ busyId, askCancel: setTarget, restart }),
    [busyId, restart],
  );

  return (
    <ActionsContext.Provider value={actions}>
      {result === null ? null : (
        <p
          className={`${styles.notice} ${local.result}`}
          data-tone={result.tone}
          data-toast=""
          role="status"
        >
          {result.text}
        </p>
      )}
      {children}
      <ConfirmDialog
        open={target !== null}
        title={CONVERT_CANCEL_DIALOG_TITLE}
        lines={target?.lines ?? []}
        confirmLabel={CONVERT_CANCEL_CONFIRM_LABEL}
        cancelLabel={CONVERT_CANCEL_ABORT_LABEL}
        danger
        busy={busyId !== null}
        onConfirm={() => {
          if (target !== null) void cancel(target.mediaId);
        }}
        onCancel={() => {
          setTarget(null);
        }}
      />
    </ActionsContext.Provider>
  );
}

/** 変換中・変換待ちの番組の「変換を取り消す」。確認の文はサーバーで組んで渡す */
export function CancelConvertButton({
  mediaId,
  programName,
  lines,
}: {
  /** 対象の録画ID */
  mediaId: number;
  /** 番組名 */
  programName: string;
  /** 確認の文（1行ずつ） */
  lines: readonly string[];
}) {
  const { busyId, askCancel } = useActions();
  return (
    <button
      type="button"
      className={`${styles.button} ${styles.dangerButton} ${local.itemButton}`}
      disabled={busyId !== null}
      aria-label={`${programName}の${CONVERT_CANCEL_LABEL}`}
      onClick={() => {
        askCancel({ mediaId, lines });
      }}
    >
      {busyId === mediaId ? CONVERT_CANCEL_BUSY_LABEL : CONVERT_CANCEL_LABEL}
    </button>
  );
}

/** 取り消した変換の「変換を始める」 */
export function RestartConvertButton({
  mediaId,
  programName,
}: {
  /** 対象の録画ID */
  mediaId: number;
  /** 番組名 */
  programName: string;
}) {
  const { busyId, restart } = useActions();
  return (
    <button
      type="button"
      className={styles.button}
      disabled={busyId !== null}
      aria-label={`${programName}の${CONVERT_RESTART_LABEL}`}
      onClick={() => {
        restart(mediaId);
      }}
    >
      {busyId === mediaId ? CONVERT_RESTART_BUSY_LABEL : CONVERT_RESTART_LABEL}
    </button>
  );
}
