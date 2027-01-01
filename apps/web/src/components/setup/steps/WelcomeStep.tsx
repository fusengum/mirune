/**
 * 初期設定ウィザード（`/setup`）の手順1「ようこそ」。何が始まるかと、準備の確認を出す。
 *
 * @see docs/design/setup-wizard.md §1
 * @module
 */
'use client';

import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { gpuEncoders, isWorkerAlive } from '../../../lib/encode-plan';
import { formatBytes } from '../../../lib/format';
import {
  CARD_READER_CANCEL_BUTTON,
  CARD_READER_CONFIRM_BUTTON,
  CARD_READER_CONFIRM_LINES,
  CARD_READER_CONFIRM_TITLE,
  CARD_READER_VALUES,
  RECHECK_BUTTON,
  READINESS_CHECKING,
  READINESS_FOUND,
  READINESS_LABELS,
  READINESS_MISSING,
  READINESS_NOT_WRITABLE,
  READINESS_TITLE,
  START_SETUP_LABEL,
  WELCOME_LEAD,
  WELCOME_NOTE,
  WELCOME_POINTS,
  WELCOME_TITLE,
  cardReaderHint,
  readinessDiskText,
  readinessTunerText,
} from '../../../lib/setup-messages';
import {
  type ReadinessItem,
  cardReaderBlocksPlayback,
  cardReaderState,
  decodedElsewhere,
  readinessItems,
  storageSpaceOf,
} from '../../../lib/setup-plan';
import { ConfirmDialog } from '../../settings/ConfirmDialog';
import shared from '../../settings/Settings.module.css';
import styles from '../Setup.module.css';
import type { StepProps } from '../SetupWizard';
import { callApi, useSetupTask } from '../api';
import { CheckList, CheckRow } from '../parts';

function readinessValue(item: ReadinessItem): string {
  if (item.state === 'ng' && item.id !== 'card') {
    return item.id === 'disk' && item.reason !== undefined
      ? READINESS_NOT_WRITABLE
      : READINESS_MISSING;
  }
  if (item.id === 'card' && item.card !== undefined) return CARD_READER_VALUES[item.card];
  if (item.state === 'wait') return READINESS_CHECKING;
  if (item.id === 'tuner') return readinessTunerText(item.tunerCount ?? 0);
  if (item.id === 'disk') return readinessDiskText(formatBytes(item.freeBytes ?? 0));
  return READINESS_FOUND;
}

/**
 * カードリーダーの行の補足と「もう一度確認」。確認中は押せない
 *
 * @param card - カードリーダーの確認の結果（okを除く）
 * @param recheck - 「もう一度確認」を押したときに呼ぶ関数
 * @returns 補足（sub）と操作（action）
 */
function cardRowExtras(
  card: Exclude<NonNullable<ReadinessItem['card']>, 'ok'>,
  recheck: () => void,
): { sub?: ReactNode; action: ReactNode } {
  return {
    ...(card === 'checking' || card === 'detected' ? {} : { sub: cardReaderHint(card) }),
    action: (
      <button
        type="button"
        className={shared.button}
        disabled={card === 'checking'}
        onClick={recheck}
      >
        {RECHECK_BUTTON}
      </button>
    ),
  };
}

/**
 * 手順1：ようこそ。何が始まるかと、準備の確認。準備の確認は、録画サーバーが自分で分かる項目のみを出す
 * （分からない項目は出さない）
 */
export function WelcomeStep({ data, setControl, setPrimary, goTo, storage }: StepProps) {
  useEffect(() => {
    setControl({ blocker: null, nextLabel: START_SETUP_LABEL });
  }, [setControl]);

  // カードリーダーの確認（録画サーバーに頼む。開いたとき、「もう一度確認」を押したとき）
  const pattern = data.recording.deployment.pattern;
  const [round, setRound] = useState(0);
  const [taskId, setTaskId] = useState<number | null>(null);
  const [requestFailed, setRequestFailed] = useState(false);
  // 最初の確認が済んだか（済むまでは、行を出さない。出てすぐ消える行を避ける）
  const [checkedOnce, setCheckedOnce] = useState(false);
  useEffect(() => {
    if (pattern === 4) return;
    let stopped = false;
    void callApi<{ taskId: number }>('POST', '/api/setup/card-reader')
      .then((result) => {
        if (stopped) return;
        if (result.body?.taskId === undefined || !result.ok) {
          setRequestFailed(true);
          return;
        }
        setTaskId(result.body.taskId);
      })
      .catch(() => {
        if (!stopped) setRequestFailed(true);
      });
    return () => {
      stopped = true;
    };
  }, [pattern, round]);
  const cardTask = useSetupTask(taskId, null, {
    intervalMs: 1500,
    onFinished: () => {
      setCheckedOnce(true);
    },
  });
  const cardState = cardReaderState({
    pattern,
    task: requestFailed ? null : cardTask,
    requestFailed,
    showChecking: checkedOnce || round > 0,
    detected: data.detected.cardReader,
    decodedElsewhere: decodedElsewhere(data.recording),
  });
  const recheckCard = () => {
    setTaskId(null);
    setRequestFailed(false);
    setRound((n) => n + 1);
  };

  // カードがないまま進むときは、確認の枠で確かめる
  const [confirmCard, setConfirmCard] = useState(false);
  const warnCard = cardReaderBlocksPlayback(cardState);
  useEffect(() => {
    if (!warnCard) return;
    setPrimary(() => {
      setConfirmCard(true);
    });
    return () => {
      setPrimary(null);
    };
  }, [warnCard, setPrimary]);

  const now = useMemo(() => new Date(), []);
  const items = useMemo(() => {
    const alive = data.encoding.workers.filter((w) => isWorkerAlive(w, now));
    return readinessItems({
      tunerCount: data.recording.tuners.filter((t) => t.role !== 'unused').length,
      storage: storage.view,
      ringFreeBytes: storageSpaceOf(data.recording.storages, 'ring')?.freeBytes ?? null,
      gpu:
        alive.length === 0
          ? null
          : alive.some((w) => gpuEncoders(w).length > 0)
            ? 'found'
            : 'missing',
      cardReader: cardState,
      holdDiskRow: true,
    });
  }, [data, storage.view, now, cardState]);

  return (
    <>
      <section className={`${shared.card} ${styles.hero}`} aria-labelledby="welcome-heading">
        <h2 id="welcome-heading" className={styles.heroTitle}>
          {WELCOME_TITLE}
        </h2>
        <p className={styles.lead}>{WELCOME_LEAD}</p>
        <ul className={styles.points}>
          {WELCOME_POINTS.map((point) => (
            <li key={point.title}>
              <b>{point.title}</b>
              {point.text}
            </li>
          ))}
        </ul>
      </section>
      <section className={shared.card} aria-labelledby="readiness-heading">
        <h2 id="readiness-heading" className={shared.cardTitle}>
          {READINESS_TITLE}
        </h2>
        {items.length === 0 ? null : (
          <CheckList>
            {items.map((item) => (
              <CheckRow
                key={item.id}
                state={item.state}
                title={READINESS_LABELS[item.id]}
                right={readinessValue(item)}
                {...(item.id === 'card' && item.card !== undefined && item.card !== 'ok'
                  ? cardRowExtras(item.card, recheckCard)
                  : {})}
              />
            ))}
          </CheckList>
        )}
        <p className={shared.cardNote}>{WELCOME_NOTE}</p>
      </section>
      <ConfirmDialog
        open={confirmCard}
        title={CARD_READER_CONFIRM_TITLE}
        lines={CARD_READER_CONFIRM_LINES}
        confirmLabel={CARD_READER_CONFIRM_BUTTON}
        cancelLabel={CARD_READER_CANCEL_BUTTON}
        onConfirm={() => {
          setConfirmCard(false);
          goTo(2);
        }}
        onCancel={() => {
          setConfirmCard(false);
        }}
      />
    </>
  );
}
