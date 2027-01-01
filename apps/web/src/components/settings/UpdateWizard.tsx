/**
 * 画面からの更新の確認（見込みの作成と、更新の開始）。「Miruneの更新」（`/settings/update`）で使う。
 *
 * 開くと見込み（`POST /api/settings/update/plan`）を頼み、完了するまで2秒ごとに読む。見込みの表（docs/design/release-update.md §7.2）を表示し、
 * 全録の更新が含まれるときは「本体のみ」か「全録も」を選択させる（既定は選択なし）。「全録も」は確認のチェックがなければ
 * 開始できない。開始すると実行（`POST /api/settings/update/apply`）を頼み、作業の番号を呼び出し側に返す。
 *
 * @see docs/design/release-update.md §7.2・§7.6
 * @module
 */

'use client';

import { useEffect, useId, useState } from 'react';
import type { UpdatePlan } from '@mirune/shared/domain';
import { UPDATE_POLL_MS } from '../../lib/app-update';
import {
  BEFORE_UPDATE_TITLE,
  CANCEL_LABEL,
  CHOICE_BODY_ONLY,
  CHOICE_WITH_RECORDING,
  CONVERT_NO_WAIT_LABEL,
  CONVERT_NO_WAIT_NOTE,
  PLAN_EXPIRED_TEXT,
  PLAN_FAILED_TEXT,
  PLAN_RETRY_LABEL,
  PLAN_RUNNING_TEXT,
  PLAN_TABLE_TITLE,
  RECORDING_CHOICE_LABEL,
  RECORDING_CONFIRM_LABEL,
  RECORDING_NONE_TEXT,
  RECORDING_UNKNOWN_NOTE,
  START_UPDATE_LABEL,
  UPDATE_BUSY_TEXT,
  UPDATE_NOT_ALLOWED_TEXT,
  UPDATE_OPTIONS_LABEL,
  UPDATE_REQUEST_FAILED,
  planNoRecordingText,
  planRecordingText,
  recordingOnlyText,
} from '../../lib/release-messages';
import {
  type PlanSelection,
  canStartUpdate,
  includeRecordingOf,
  needsRecordingChoice,
  planBlockers,
  planLines,
} from '../../lib/update-plan';
import type { UpdateTaskView } from '../../lib/update-requests';
import { callApi } from '../setup/api';
import { ReleaseNotes } from './ReleaseNotes';
import styles from './Settings.module.css';

/** 見込みの表と、全録の扱いの選択（状態は呼び出し側が持つ） */
export function UpdatePlanView({
  plan,
  version,
  recordingOnly,
  selection,
  busy,
  onChange,
  onStart,
  onCancel,
}: {
  /** 見込み */
  plan: UpdatePlan;
  /** 更新先のバージョン */
  version: string;
  /** 全録のみの更新（「全録の更新が残っています。」から開いた） */
  recordingOnly: boolean;
  /** 選択の状態 */
  selection: PlanSelection;
  /** 開始の依頼の最中 */
  busy: boolean;
  /** 選択を変更した */
  onChange: (next: PlanSelection) => void;
  /** 「更新を開始する」 */
  onStart: () => void;
  /** 「キャンセル」 */
  onCancel: () => void;
}) {
  const groupId = useId();
  const needs = needsRecordingChoice(plan);
  const stations = plan.plan.recording.stations;
  const blockers = planBlockers(plan);
  const lines = planLines(plan, selection.waitConvert);
  const convertActive = (plan.plan.info?.convert?.active ?? 0) > 0 && plan.plan.workerReplaced;
  const showConfirm = recordingOnly ? needs : needs && selection.choice === 'recording';
  const can = canStartUpdate(plan, recordingOnly, selection);

  let lead: string;
  if (recordingOnly) lead = needs ? recordingOnlyText(stations) : RECORDING_NONE_TEXT;
  else lead = needs ? planRecordingText(stations) : planNoRecordingText(version);

  return (
    <div className={styles.wizard}>
      <p className={styles.strong}>{lead}</p>
      {needs && plan.plan.recording.state === 'unknown' ? (
        <p className={styles.cardNote}>{RECORDING_UNKNOWN_NOTE}</p>
      ) : null}
      {needs && !recordingOnly ? (
        <fieldset className={styles.field}>
          <legend className={styles.fieldLabel} id={groupId}>
            {RECORDING_CHOICE_LABEL}
          </legend>
          <ul className={styles.list} aria-labelledby={groupId}>
            {(
              [
                ['body', CHOICE_BODY_ONLY],
                ['recording', CHOICE_WITH_RECORDING],
              ] as const
            ).map(([value, label]) => (
              <li key={value} className={styles.listItem}>
                <label className={styles.optionCheck}>
                  <input
                    type="radio"
                    name={`${groupId}-recording`}
                    value={value}
                    checked={selection.choice === value}
                    onChange={() => {
                      onChange({
                        ...selection,
                        choice: value,
                        confirmed: false,
                      });
                    }}
                  />
                  <span className={styles.strong}>{label}</span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
      ) : null}
      {showConfirm ? (
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={selection.confirmed}
            onChange={(e) => {
              onChange({ ...selection, confirmed: e.target.checked });
            }}
          />
          <span>{RECORDING_CONFIRM_LABEL}</span>
        </label>
      ) : null}
      {lines.length === 0 ? null : (
        <section aria-label={PLAN_TABLE_TITLE}>
          <h3 className={styles.fieldLabel}>{PLAN_TABLE_TITLE}</h3>
          <ul className={styles.list}>
            {lines.map((line) => (
              <li key={line} className={styles.listItem}>
                {line}
              </li>
            ))}
          </ul>
        </section>
      )}
      {convertActive && !recordingOnly ? (
        // 細かい選択は既定で閉じる（選択済みなら開いたまま表示する）
        <details className={styles.details} open={!selection.waitConvert}>
          <summary className={styles.summary}>{UPDATE_OPTIONS_LABEL}</summary>
          <div className={styles.detailsBody}>
            <label className={styles.check}>
              <input
                type="checkbox"
                checked={!selection.waitConvert}
                onChange={(e) => {
                  onChange({ ...selection, waitConvert: !e.target.checked });
                }}
              />
              <span>{CONVERT_NO_WAIT_LABEL}</span>
            </label>
            {selection.waitConvert ? null : (
              <p className={styles.cardNote}>{CONVERT_NO_WAIT_NOTE}</p>
            )}
          </div>
        </details>
      ) : null}
      {plan.beforeUpdate === '' || recordingOnly ? null : (
        <section aria-label={BEFORE_UPDATE_TITLE}>
          <h3 className={styles.fieldLabel}>{BEFORE_UPDATE_TITLE}</h3>
          <ReleaseNotes notes={plan.beforeUpdate} collapse={false} />
        </section>
      )}
      {blockers.map((text) => (
        <p key={text} className={styles.notice} data-tone="danger" role="alert">
          {text}
        </p>
      ))}
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={!can || busy}
          aria-busy={busy}
          onClick={onStart}
        >
          {START_UPDATE_LABEL}
        </button>
        <button type="button" className={styles.button} onClick={onCancel}>
          {CANCEL_LABEL}
        </button>
      </div>
    </div>
  );
}

/**
 * 依頼の失敗の文
 *
 * @param error 応答の`error`
 * @returns 表示の文
 */
function startErrorText(error: unknown): string {
  if (error === 'busy') return UPDATE_BUSY_TEXT;
  if (error === 'plan_required') return PLAN_EXPIRED_TEXT;
  if (error === 'min_update_from') return UPDATE_NOT_ALLOWED_TEXT;
  return UPDATE_REQUEST_FAILED;
}

/** 更新の確認。見込みを作成し、確認のあと実行を頼む */
export function UpdateWizard({
  version,
  recordingOnly,
  onStarted,
  onCancel,
}: {
  /** 更新先のバージョン（`0.12.0`の形） */
  version: string;
  /** 全録のみの更新（今のバージョンに対して、全録を再作成する） */
  recordingOnly: boolean;
  /** 実行を頼めた。作業の番号 */
  onStarted: (taskId: number) => void;
  /** 閉じた */
  onCancel: () => void;
}) {
  const [planTask, setPlanTask] = useState<UpdateTaskView | null>(null);
  const [planId, setPlanId] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<PlanSelection>({
    choice: null,
    confirmed: false,
    waitConvert: true,
  });

  // 見込みを頼む
  useEffect(() => {
    let stopped = false;
    void callApi<{ taskId: number }>('POST', '/api/settings/update/plan', { version })
      .then((r) => {
        if (stopped) return;
        if (r.ok && r.body !== null) setPlanId(r.body.taskId);
        else setError(startErrorText((r.body as { error?: unknown } | null)?.error));
      })
      .catch(() => {
        if (!stopped) setError(UPDATE_REQUEST_FAILED);
      });
    return () => {
      stopped = true;
    };
  }, [version, attempt]);

  // 見込みが終わるまで読む
  useEffect(() => {
    if (planId === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const r = await callApi<UpdateTaskView>(
        'GET',
        `/api/settings/update/plan?id=${String(planId)}`,
      ).catch(() => null);
      if (stopped) return;
      const task = r?.ok === true ? r.body : null;
      if (task !== null) {
        setPlanTask(task);
        if (task.status === 'done' || task.status === 'failed') return;
      }
      timer = setTimeout(() => void tick(), UPDATE_POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [planId]);

  const start = async (plan: UpdatePlan) => {
    setBusy(true);
    setError(null);
    const includeRecording = includeRecordingOf(plan, recordingOnly, selection);
    try {
      const r = await callApi<{ taskId: number }>('POST', '/api/settings/update/apply', {
        version,
        includeRecording,
        waitConvert: selection.waitConvert,
        ...(includeRecording ? { recordingConfirmed: selection.confirmed } : {}),
      });
      if (r.ok && r.body !== null) onStarted(r.body.taskId);
      else setError(startErrorText((r.body as { error?: unknown } | null)?.error));
    } catch {
      setError(UPDATE_REQUEST_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const retry = (
    <div className={styles.actions}>
      <button
        type="button"
        className={styles.button}
        onClick={() => {
          setPlanTask(null);
          setPlanId(null);
          setError(null);
          setAttempt((n) => n + 1);
        }}
      >
        {PLAN_RETRY_LABEL}
      </button>
      <button type="button" className={styles.button} onClick={onCancel}>
        {CANCEL_LABEL}
      </button>
    </div>
  );

  if (planTask?.status === 'failed' || (planTask?.status === 'done' && planTask.plan === null)) {
    return (
      <div className={styles.wizard}>
        <p className={styles.notice} data-tone="danger" role="alert">
          {PLAN_FAILED_TEXT}
        </p>
        {planTask.error === null ? null : <p className={styles.cardNote}>{planTask.error}</p>}
        {retry}
      </div>
    );
  }
  if (planTask?.status === 'done' && planTask.plan !== null) {
    const plan = planTask.plan;
    return (
      <>
        <UpdatePlanView
          plan={plan}
          version={version}
          recordingOnly={recordingOnly}
          selection={selection}
          busy={busy}
          onChange={setSelection}
          onStart={() => {
            void start(plan);
          }}
          onCancel={onCancel}
        />
        {error === null ? null : (
          <p className={styles.notice} data-tone="danger" role="alert">
            {error}
          </p>
        )}
      </>
    );
  }
  if (error !== null) {
    return (
      <div className={styles.wizard}>
        <p className={styles.notice} data-tone="danger" role="alert">
          {error}
        </p>
        {retry}
      </div>
    );
  }
  return (
    <div className={styles.wizard}>
      <p className={styles.muted} role="status">
        {PLAN_RUNNING_TEXT}
      </p>
      <div className={styles.actions}>
        <button type="button" className={styles.button} onClick={onCancel}>
          {CANCEL_LABEL}
        </button>
      </div>
    </div>
  );
}
