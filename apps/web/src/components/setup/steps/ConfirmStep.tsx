/**
 * 初期設定ウィザード（`/setup`）の手順7「確認と開始」。決めたことの要約を出し、全録を始める。
 *
 * @see docs/design/setup-wizard.md §1
 * @module
 */
'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { estimateCapacity } from '@mirune/shared/domain';
import { gpuEncoders, isWorkerAlive } from '../../../lib/encode-plan';
import { approxBytes, formatBytes, qualityLabels } from '../../../lib/format';
import {
  CHANNEL_NONE_TEXT,
  CONFIRM_LEAD,
  CONFIRM_NOTE,
  HOME_BUTTON,
  SAVE_FAILED_TEXT,
  STARTED_GUIDE,
  STARTED_GUIDE_NOTE,
  STARTED_PREPARING,
  STARTED_SAVED,
  STARTED_TEXT,
  STARTED_TITLE,
  STARTING_TITLE,
  START_APPLY_FAILED_TEXT,
  START_BUTTON,
  START_CANCEL_BUTTON,
  START_CONFIRM_BUTTON,
  START_CONFIRM_TITLE,
  START_FAILED_TEXT,
  START_NOT_QUEUED_TEXT,
  STATUS_BUTTON,
  SUMMARY_ENCODING_DR,
  SUMMARY_ENCODING_OFF,
  SUMMARY_ENCODING_ON,
  SUMMARY_LABELS,
  SUMMARY_NOTIFY_OFF,
  SUMMARY_NOTIFY_ON,
  SUMMARY_RESERVE_NONE,
  SUMMARY_TITLE,
  ringDaysOptionText,
  startConfirmText,
  startedRecordingText,
  blockerText,
  summaryChannelsText,
  summaryKeepDrText,
  summaryKeepText,
  summaryStorageText,
  summaryTunersText,
} from '../../../lib/setup-messages';
import { configIssueText, retentionDaysText } from '../../../lib/settings-messages';
import { noReserveOf } from '../../../lib/settings-plan';
import {
  ALL_HOURS_MASK,
  countBands,
  draftOf,
  judgeCapacity,
  storageSpaceOf,
} from '../../../lib/setup-plan';
import { ConfirmDialog } from '../../settings/ConfirmDialog';
import shared from '../../settings/Settings.module.css';
import styles from '../Setup.module.css';
import type { StepProps } from '../SetupWizard';
import { callApi } from '../api';
import { CheckList, CheckRow, type SummaryRow, SummaryList } from '../parts';

/** 録画の準備（設定の反映）の進み具合を読む間隔 */
const APPLY_POLL_MS = 3000;

interface StartResponse {
  enqueueFailed?: boolean;
  save?: { revisions?: { id: number; target: string }[] };
}

interface RevisionView {
  id: number;
  status: 'pending' | 'applied' | 'failed' | 'superseded';
}

/** 始めたあとの状態。preparing：録画の準備中、recording：録画が始まった、failed：始められなかった */
interface Started {
  phase: 'preparing' | 'recording' | 'failed';
  revisionId: number | null;
}

/**
 * 手順7：確認と開始。決めたことの要約（項目ごとに「変更」でその手順へ）と、下のフッターの「全録を始める」。
 * 確認の枠は1文。始めたあとは、進み具合3つ（設定の保存、録画の準備、番組表の準備）と「ホームへ」「全録の状態を見る」
 */
export function ConfirmStep({ data, setControl, setPrimary, goTo }: StepProps) {
  const { recording, state, encoding, notify } = data;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issues, setIssues] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<Started | null>(null);
  // 始めたときの局の数（始めたあとは、サーバーの値を読み直さない）
  const [startedCount, setStartedCount] = useState(0);

  const drafts = useMemo(
    () => recording.channels.map((c) => ({ channel: c, draft: draftOf(state, c) })),
    [recording.channels, state],
  );
  const enabled = drafts.filter(({ draft, channel }) => draft.timeshiftEnabled && !channel.isSub);
  const enabledCount = drafts.filter(({ draft }) => draft.timeshiftEnabled).length;
  const storeMode = state.draft.storeMode;
  const dr = storeMode === 'dr';
  const estimate = estimateCapacity(
    drafts.map(({ channel, draft }) => ({
      ...draft,
      measuredGbPerHour: channel.measuredGbPerHour,
      measuredConverted: channel.measuredConverted,
    })),
    dr ? 'dr' : 'convert',
  );
  const capacity = judgeCapacity({
    ringBytes: estimate.ringBytes,
    convertedBytes: estimate.convertedBytes,
    ring: storageSpaceOf(recording.storages, 'ring'),
    archive: storageSpaceOf(recording.storages, 'archive'),
  });

  useEffect(() => {
    setControl({
      blocker:
        enabledCount === 0
          ? CHANNEL_NONE_TEXT
          : storeMode === null
            ? blockerText('store_mode_unset')
            : null,
      nextLabel: START_BUTTON,
      nextDisabled: busy,
      hideFooter: started !== null,
    });
  }, [enabledCount, storeMode, busy, started, setControl]);
  useEffect(() => {
    setPrimary(() => {
      setConfirm(true);
    });
    return () => {
      setPrimary(null);
    };
  }, [setPrimary]);

  // 始めたあと：設定の反映（録画の準備）が済むまで、数秒ごとに読む
  const revisionId = started?.revisionId ?? null;
  const preparing = started?.phase === 'preparing';
  useEffect(() => {
    if (!preparing || revisionId === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const result = await callApi<{ revisions: RevisionView[] }>(
        'GET',
        '/api/settings/recording',
      ).catch(() => null);
      if (stopped) return;
      const revision = result?.body?.revisions.find((r) => r.id === revisionId);
      if (revision?.status === 'applied' || revision?.status === 'superseded') {
        setStarted({ phase: 'recording', revisionId });
        return;
      }
      if (revision?.status === 'failed') {
        setStarted({ phase: 'failed', revisionId });
        return;
      }
      timer = setTimeout(() => void tick(), APPLY_POLL_MS);
    };
    timer = setTimeout(() => void tick(), APPLY_POLL_MS);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [preparing, revisionId]);

  const start = async () => {
    setConfirm(false);
    setBusy(true);
    setError(null);
    setIssues([]);
    try {
      const result = await callApi<StartResponse>('POST', '/api/setup/start');
      if (!result.ok) {
        setIssues((result.body?.issues ?? []).map(configIssueText));
        setError(result.status === 400 ? START_FAILED_TEXT : SAVE_FAILED_TEXT);
        return;
      }
      const revision = result.body?.save?.revisions?.find((r) => r.target === 'mirakc_a');
      setStartedCount(enabledCount);
      setStarted(
        result.body?.enqueueFailed === true
          ? { phase: 'failed', revisionId: null }
          : // 反映する設定がない（すでに同じ設定で動いている）ときは、そのまま録画中
            {
              phase: revision === undefined ? 'recording' : 'preparing',
              revisionId: revision?.id ?? null,
            },
      );
      window.scrollTo({ top: 0 });
    } catch {
      setError(SAVE_FAILED_TEXT);
    } finally {
      setBusy(false);
    }
  };

  if (started !== null) {
    const recordingNow = started.phase === 'recording';
    return (
      <section className={`${shared.card} ${styles.hero}`} aria-labelledby="started-heading">
        <h2 id="started-heading" className={styles.heroTitle}>
          {recordingNow ? STARTED_TITLE : STARTING_TITLE}
        </h2>
        <div role="status">
          <CheckList>
            <CheckRow state="ok" title={STARTED_SAVED} />
            <CheckRow
              state={recordingNow ? 'ok' : started.phase === 'failed' ? 'ng' : 'wait'}
              title={recordingNow ? startedRecordingText(startedCount) : STARTED_PREPARING}
            />
            <CheckRow state="wait" title={STARTED_GUIDE} sub={STARTED_GUIDE_NOTE} />
          </CheckList>
        </div>
        {started.phase === 'failed' ? (
          <p className={shared.notice} data-tone="warn" role="alert">
            {started.revisionId === null ? START_NOT_QUEUED_TEXT : START_APPLY_FAILED_TEXT}
          </p>
        ) : null}
        {started.phase === 'preparing' ? null : (
          <>
            {recordingNow ? <p className={styles.lead}>{STARTED_TEXT}</p> : null}
            <div className={styles.row}>
              <Link href="/" className={`${shared.button} ${shared.primary} ${styles.big}`}>
                {HOME_BUTTON}
              </Link>
              <Link href="/status" className={shared.button}>
                {STATUS_BUTTON}
              </Link>
            </div>
          </>
        )}
      </section>
    );
  }

  const usedTuners = recording.tuners.filter((t) => t.role !== 'unused');
  const usedHostIds = new Set(usedTuners.map((t) => t.hostId));
  const place = recording.hosts.some((h) => h.kind === 'local' && usedHostIds.has(h.id))
    ? 'local'
    : 'remote';
  // 検出した機種名（機種が1つのときだけ、要約に出す）
  const modelName = recording.tuners.find((t) => t.preset !== null)?.preset ?? null;
  const firstDraft = enabled[0]?.draft;
  const now = new Date();
  const gpu = encoding.workers.some((w) => isWorkerAlive(w, now) && gpuEncoders(w).length > 0);

  const rows: SummaryRow[] = [
    {
      label: SUMMARY_LABELS.tuners,
      value: summaryTunersText({
        place,
        model:
          place === 'local' && modelName !== null && !modelName.includes('、') ? modelName : null,
        timeshift: countBands(recording.tuners, 'timeshift'),
      }),
      onChange: () => {
        goTo(2);
      },
    },
    ...(noReserveOf(recording).reserveNone
      ? [{ label: SUMMARY_LABELS.reserve, value: SUMMARY_RESERVE_NONE }]
      : []),
    {
      label: SUMMARY_LABELS.channels,
      value: summaryChannelsText(enabled.map(({ channel }) => channel.name)),
      onChange: () => {
        goTo(4);
      },
    },
    {
      label: SUMMARY_LABELS.keep,
      value: dr
        ? summaryKeepDrText({
            ringDays: ringDaysOptionText(firstDraft?.ringDays ?? state.draft.defaults.ringDays),
            retention: retentionDaysText(
              firstDraft?.retentionDays ?? state.draft.defaults.retentionDays,
            ),
            allHours: enabled.every(({ draft }) => draft.keepHoursMask === ALL_HOURS_MASK),
          })
        : summaryKeepText({
            ringDays: ringDaysOptionText(firstDraft?.ringDays ?? state.draft.defaults.ringDays),
            quality: qualityLabels[firstDraft?.quality ?? state.draft.defaults.quality],
            retention: retentionDaysText(
              firstDraft?.retentionDays ?? state.draft.defaults.retentionDays,
            ),
            allHours: enabled.every(({ draft }) => draft.keepHoursMask === ALL_HOURS_MASK),
          }),
      onChange: () => {
        goTo(4);
      },
    },
    {
      label: SUMMARY_LABELS.storage,
      value: summaryStorageText({
        place: data.hostPaths.ring,
        need: approxBytes(capacity.needBytes),
        free: capacity.level === 'unknown' ? null : formatBytes(capacity.freeBytes),
      }),
    },
    {
      label: SUMMARY_LABELS.encoding,
      value: dr ? SUMMARY_ENCODING_DR : gpu ? SUMMARY_ENCODING_ON : SUMMARY_ENCODING_OFF,
      onChange: () => {
        goTo(5);
      },
    },
    {
      label: SUMMARY_LABELS.notify,
      value: notify.configured ? SUMMARY_NOTIFY_ON : SUMMARY_NOTIFY_OFF,
      onChange: () => {
        goTo(6);
      },
    },
  ];

  return (
    <>
      <p className={styles.lead}>{CONFIRM_LEAD}</p>
      <section className={shared.card} aria-labelledby="summary-heading">
        <h2 id="summary-heading" className={shared.cardTitle}>
          {SUMMARY_TITLE}
        </h2>
        <SummaryList rows={rows} />
        <p className={shared.cardNote}>{CONFIRM_NOTE}</p>
      </section>
      {issues.map((issue) => (
        <p key={issue} className={shared.notice} data-tone="danger" role="alert">
          {issue}
        </p>
      ))}
      {error === null ? null : (
        <p className={shared.notice} data-tone="danger" role="alert">
          {error}
        </p>
      )}
      <ConfirmDialog
        open={confirm}
        title={START_CONFIRM_TITLE}
        lines={[startConfirmText(enabledCount)]}
        confirmLabel={START_CONFIRM_BUTTON}
        cancelLabel={START_CANCEL_BUTTON}
        busy={busy}
        onConfirm={() => {
          void start();
        }}
        onCancel={() => {
          setConfirm(false);
        }}
      />
    </>
  );
}
