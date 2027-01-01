/**
 * 初期設定ウィザード（`/setup`）の手順5「変換」。見つかったGPUの使い方（エンコーダー、同時に変換する数、時間帯）を決める。
 *
 * @see docs/design/setup-wizard.md §1
 * @module
 */
'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  type EncodeBackend,
  countKeepHours,
  encodeBackendValues,
  isReadyBackend,
  isUnavailableBackend,
} from '@mirune/shared/domain';
import { capacityOf, gpuEncoders, isWorkerAlive } from '../../../lib/encode-plan';
import { workerLabel } from '../../../lib/host-label';
import {
  DETAILS_LABEL,
  ENCODE_BACKEND_LABEL,
  ENCODE_CONCURRENCY_LABEL,
  ENCODE_MACHINE_DOWN,
  ENCODE_MACHINE_DOWN_TEXT,
  ENCODE_MACHINE_NAME,
  ENCODE_WINDOW_END_LABEL,
  ENCODE_WINDOW_LABEL,
  ENCODE_WINDOW_OPTIONS,
  ENCODE_WINDOW_START_LABEL,
  ENCODING_DECIDED,
  ENCODING_DECIDED_NONE,
  ENCODING_DETAILS_NOTE,
  ENCODING_DECIDED_DR,
  ENCODING_LEAD,
  ENCODING_LEAD_DR,
  ENCODING_LEAD_DR_NO_GPU,
  ENCODING_LEAD_NO_GPU,
  GPU_MISSING,
  GPU_MISSING_NOTE,
  GPU_MISSING_TEXT,
  GPU_NAME,
  GPU_READY,
  GPU_TITLE,
  RECHECK_BUTTON,
  encodeOutlookText,
  setupFailureText,
} from '../../../lib/setup-messages';
import {
  ENCODER_LABELS,
  ENCODER_NOT_READY,
  ENCODER_UNAVAILABLE,
  encodeWindowText,
} from '../../../lib/settings-messages';
import { draftOf } from '../../../lib/setup-plan';
import shared from '../../settings/Settings.module.css';
import styles from '../Setup.module.css';
import type { StepProps } from '../SetupWizard';
import { callApi } from '../api';
import { CheckList, CheckRow, Decided, Details } from '../parts';

const HOURS = Array.from({ length: 24 }, (_, h) => h);

/**
 * 手順5：変換。見つかったGPUをそのまま使う。エンコーダーの選択、同時に変換する数、変換を行う時間帯は
 * 「細かく設定する」にたたみ、変えたときだけ「次へ」で保存する。GPUが見つからなくても、全録は始められる
 */
export function EncodingStep({ data, setControl, setSave, refresh }: StepProps) {
  const now = useMemo(() => new Date(), []);
  // DR（放送画質）のまま残すときは変換を行わない（視聴に使用するGPUの確認のみ。docs/design/dr-store.md §8）
  const dr = data.state.draft.storeMode === 'dr';
  const alive = data.encoding.workers.filter(
    (w) => isWorkerAlive(w, now) && w.roles.includes('encoder'),
  );
  // 変換に使うマシン：GPUのあるもの（NVIDIA・Intel・AMD）を先に（初期設定で扱うのは1台。ほかは、あとで設定の「変換」から）
  const worker = alive.find((w) => gpuEncoders(w).length > 0) ?? alive[0];
  const gpuEncoder = worker === undefined ? undefined : gpuEncoders(worker)[0];

  const [backend, setBackend] = useState<EncodeBackend>(worker?.encodeBackend ?? 'auto');
  const [concurrency, setConcurrency] = useState(worker?.concurrency ?? 1);
  const [windowed, setWindowed] = useState(
    (worker?.windowStart ?? null) !== null && (worker?.windowEnd ?? null) !== null,
  );
  const [start, setStart] = useState(worker?.windowStart ?? 1);
  const [end, setEnd] = useState(worker?.windowEnd ?? 7);

  const contentHours = useMemo(
    () =>
      data.recording.channels.reduce((sum, c) => {
        const d = draftOf(data.state, c);
        return d.timeshiftEnabled ? sum + countKeepHours(d.keepHoursMask) : sum;
      }, 0),
    [data],
  );
  const capacity = useMemo(
    () =>
      capacityOf(
        data.encoding.workers.map((w) =>
          w.id === worker?.id
            ? {
                ...w,
                encodeBackend: backend,
                concurrency,
                windowStart: windowed ? start : null,
                windowEnd: windowed ? end : null,
              }
            : w,
        ),
        contentHours,
        now,
      ),
    [
      data.encoding.workers,
      worker?.id,
      backend,
      concurrency,
      windowed,
      start,
      end,
      contentHours,
      now,
    ],
  );

  useEffect(() => {
    setControl({ blocker: null });
  }, [setControl]);

  const changed =
    worker !== undefined &&
    (backend !== worker.encodeBackend ||
      concurrency !== worker.concurrency ||
      (windowed ? start : null) !== worker.windowStart ||
      (windowed ? end : null) !== worker.windowEnd);

  const save = async (): Promise<true | false | string> => {
    if (worker === undefined || !changed) return true;
    const result = await callApi('PUT', `/api/settings/encoding/workers/${worker.id}`, {
      encodeBackend: backend,
      concurrency,
      windowStart: windowed && start !== end ? start : null,
      windowEnd: windowed && start !== end ? end : null,
    }).catch(() => null);
    if (result?.ok !== true) return setupFailureText(result);
    refresh();
    return true;
  };
  useEffect(() => {
    setSave(save);
    return () => {
      setSave(null);
    };
  });

  if (worker === undefined || gpuEncoder === undefined) {
    return (
      <>
        <p className={styles.lead}>{dr ? ENCODING_LEAD_DR_NO_GPU : ENCODING_LEAD_NO_GPU}</p>
        <section className={shared.card} aria-labelledby="gpu-heading">
          <h2 id="gpu-heading" className={shared.cardTitle}>
            {GPU_TITLE}
          </h2>
          <CheckList>
            <CheckRow
              state="ng"
              title={worker === undefined ? ENCODE_MACHINE_NAME : GPU_NAME}
              right={worker === undefined ? ENCODE_MACHINE_DOWN : GPU_MISSING}
            />
          </CheckList>
          <p className={shared.notice} data-tone="warn" role="status">
            {worker === undefined ? ENCODE_MACHINE_DOWN_TEXT : GPU_MISSING_TEXT}
          </p>
          <div className={styles.row}>
            <button type="button" className={shared.button} onClick={refresh}>
              {RECHECK_BUTTON}
            </button>
          </div>
          {worker === undefined ? null : <p className={shared.cardNote}>{GPU_MISSING_NOTE}</p>}
        </section>
        <Decided>{ENCODING_DECIDED_NONE}</Decided>
      </>
    );
  }

  return (
    <>
      <p className={styles.lead}>{dr ? ENCODING_LEAD_DR : ENCODING_LEAD}</p>
      <section className={shared.card} aria-labelledby="gpu-heading">
        <h2 id="gpu-heading" className={shared.cardTitle}>
          {GPU_TITLE}
        </h2>
        <CheckList>
          <CheckRow
            state="ok"
            title={ENCODER_LABELS[gpuEncoder] ?? GPU_NAME}
            sub={workerLabel(worker, data.encoding.workers.indexOf(worker))}
            right={GPU_READY}
          />
        </CheckList>
        {contentHours > 0 && !dr ? (
          <p className={shared.notice} data-tone={capacity.ok ? 'ok' : 'warn'} role="status">
            {encodeOutlookText(capacity)}
          </p>
        ) : null}
        <Details summary={DETAILS_LABEL}>
          <div className={shared.fieldRow}>
            <label className={shared.field}>
              <span className={shared.fieldLabel}>{ENCODE_BACKEND_LABEL}</span>
              <select
                className={shared.select}
                value={backend}
                onChange={(event) => {
                  setBackend(event.target.value as EncodeBackend);
                }}
              >
                {encodeBackendValues.map((value) => (
                  <option
                    key={value}
                    value={value}
                    disabled={
                      !isReadyBackend(value) ||
                      isUnavailableBackend(worker.availableEncoders, value)
                    }
                  >
                    {ENCODER_LABELS[value]}
                    {!isReadyBackend(value)
                      ? `（${ENCODER_NOT_READY}）`
                      : isUnavailableBackend(worker.availableEncoders, value)
                        ? `（${ENCODER_UNAVAILABLE}）`
                        : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className={shared.field}>
              <span className={shared.fieldLabel}>{ENCODE_CONCURRENCY_LABEL}</span>
              <select
                className={shared.select}
                value={concurrency}
                onChange={(event) => {
                  setConcurrency(Number(event.target.value));
                }}
              >
                {[1, 2, 3, 4].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </label>
            <label className={shared.field}>
              <span className={shared.fieldLabel}>{ENCODE_WINDOW_LABEL}</span>
              <select
                className={shared.select}
                value={windowed ? 'pick' : 'all'}
                onChange={(event) => {
                  setWindowed(event.target.value === 'pick');
                }}
              >
                <option value="all">{ENCODE_WINDOW_OPTIONS.all}</option>
                <option value="pick">{ENCODE_WINDOW_OPTIONS.pick}</option>
              </select>
            </label>
            {windowed ? (
              <>
                <label className={shared.field}>
                  <span className={shared.fieldLabel}>{ENCODE_WINDOW_START_LABEL}</span>
                  <select
                    className={shared.select}
                    value={start}
                    onChange={(event) => {
                      setStart(Number(event.target.value));
                    }}
                  >
                    {HOURS.map((h) => (
                      <option key={h} value={h}>
                        {h}:00
                      </option>
                    ))}
                  </select>
                </label>
                <label className={shared.field}>
                  <span className={shared.fieldLabel}>{ENCODE_WINDOW_END_LABEL}</span>
                  <select
                    className={shared.select}
                    value={end}
                    onChange={(event) => {
                      setEnd(Number(event.target.value));
                    }}
                  >
                    {HOURS.map((h) => (
                      <option key={h} value={h}>
                        {h}:00
                      </option>
                    ))}
                  </select>
                </label>
              </>
            ) : null}
          </div>
          {windowed ? <p className={shared.cardNote}>{encodeWindowText(start, end)}</p> : null}
          <p className={shared.cardNote}>{ENCODING_DETAILS_NOTE}</p>
        </Details>
      </section>
      <Decided>{dr ? ENCODING_DECIDED_DR : ENCODING_DECIDED}</Decided>
    </>
  );
}
