/**
 * 「保存先と自動削除」の、ディスクの追加のウィザード（用途・ディスク・確認・実行・完了）。
 *
 * 一覧・フォーマット・マウントは`/api/settings/disks/*`に頼み（guardが実行する）、終わったら、guardの結果のパスで
 * 保存先の確認（`/api/settings/disks/register`）と登録（`/api/settings/machines/storages`）を行う。
 * 作業の状態は`/api/setup/tasks/{id}`を1秒ごとに読む。
 *
 * @see docs/design/disk-wizard.md §7
 * @module
 */
'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import type { DiskCandidate, SetupTaskResult, SetupTaskView } from '@mirune/shared/domain';
import {
  DISK_BACK,
  DISK_BUSY,
  DISK_CLOSE,
  DISK_CONFIRM_FORMAT_BUTTON,
  DISK_CONFIRM_FORMAT_WARNING,
  DISK_CONFIRM_HEADING,
  DISK_CONFIRM_MODEL_LABEL,
  DISK_CONFIRM_MOUNT_BUTTON,
  DISK_CONFIRM_SERIAL_LABEL,
  DISK_DONE_HEADING,
  DISK_LIST_DETECTING,
  DISK_LIST_EMPTY,
  DISK_LIST_FAILED,
  DISK_LIST_HEADING,
  DISK_LIST_PROPAGATION,
  DISK_LIST_RETRY,
  DISK_LIST_WSL,
  DISK_NEXT,
  DISK_PURPOSE_HEADING,
  DISK_PURPOSE_LEAD,
  DISK_REQUEST_FAILED,
  DISK_RING_LINK,
  DISK_RING_NEXT,
  DISK_RUN_HEADING,
  DISK_RUN_NOTE,
  DISK_WIZARD_LEAD,
  diskConfirmMatches,
  diskConfirmMountText,
  diskDoneText,
  diskFailureText,
  diskName,
  diskReasonText,
  diskRunText,
  diskSpecText,
  diskStateText,
} from '../../lib/disk-messages';
import { callApi, useSetupTask } from '../setup/api';
import shared from './Settings.module.css';

type Purpose = 'ring' | 'archive';
type Step = 'purpose' | 'disk' | 'confirm' | 'run' | 'done';
type MountedResult = Extract<SetupTaskResult, { kind: 'disk-format' | 'disk-mount' }>;

/** マウントしたディスクが中から見えないときに、確認をやり直す回数と間隔 */
const VISIBLE_RETRIES = 3;
const VISIBLE_RETRY_MS = 5000;

/**
 * ディスクの追加のウィザードを表示する。設定画面「保存先と自動削除」の保存先の欄で使う。
 */
export function DiskWizard({
  purposeLabels,
  active,
  onAdded,
  onClose,
}: {
  /** 用途の名前（保存の方式に合わせた「全録の録画先」「変換済みの保存先」など） */
  purposeLabels: Record<Purpose, string>;
  /** 待ちか実行中のフォーマット・マウントの作業。あれば実行の画面から始める */
  active: { taskId: number; purpose: Purpose } | null;
  /** 保存先を登録したときに呼ぶ（画面を読み直す） */
  onAdded: () => void;
  /** ウィザードを閉じる */
  onClose: () => void;
}) {
  const [step, setStep] = useState<Step>(active === null ? 'purpose' : 'run');
  const [purpose, setPurpose] = useState<Purpose>(active?.purpose ?? 'archive');
  const [listTaskId, setListTaskId] = useState<number | null>(null);
  const [selected, setSelected] = useState<DiskCandidate | null>(null);
  const [typed, setTyped] = useState('');
  const [workTaskId, setWorkTaskId] = useState<number | null>(active?.taskId ?? null);
  const [probeTaskId, setProbeTaskId] = useState<number | null>(null);
  const [mounted, setMounted] = useState<MountedResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [visibleTries, setVisibleTries] = useState(0);
  const headingId = useId();
  const confirmId = useId();

  const listTask = useSetupTask(listTaskId, null, { intervalMs: 1000 });
  const list =
    listTask?.status === 'done' && listTask.result?.kind === 'disk-list' ? listTask.result : null;

  const register = async (workId: number) => {
    const r = await callApi<{ taskId: number }>('POST', '/api/settings/disks/register', {
      taskId: workId,
    }).catch(() => null);
    if (r?.ok !== true || r.body?.taskId === undefined) {
      setError(DISK_REQUEST_FAILED);
      return;
    }
    setProbeTaskId(r.body.taskId);
  };

  const workTask = useSetupTask(workTaskId, null, {
    intervalMs: 1000,
    onFinished: (finished: SetupTaskView) => {
      if (finished.status !== 'done' || finished.result === null) {
        setError(diskFailureText(finished.errorKind ?? null));
        return;
      }
      setMounted(finished.result as MountedResult);
      void register(finished.id);
    },
  });

  const probeTask = useSetupTask(probeTaskId, null, {
    intervalMs: 1000,
    onFinished: (finished: SetupTaskView) => {
      void (async () => {
        if (finished.status !== 'done' || finished.result?.kind !== 'probe-storage') {
          if (finished.errorKind === 'disk_not_visible' && visibleTries + 1 < VISIBLE_RETRIES) {
            setVisibleTries((n) => n + 1);
            setProbeTaskId(null);
            await new Promise((resolve) => setTimeout(resolve, VISIBLE_RETRY_MS));
            if (workTaskId !== null) await register(workTaskId);
            return;
          }
          setError(diskFailureText(finished.errorKind ?? null));
          return;
        }
        if (mounted === null) return;
        const added = await callApi('POST', '/api/settings/machines/storages', {
          kind: purpose,
          path: mounted.containerPath,
          taskId: finished.id,
        }).catch(() => null);
        if (added?.ok !== true) {
          setError(DISK_REQUEST_FAILED);
          return;
        }
        setStep('done');
        onAdded();
      })();
    },
  });

  const detect = async () => {
    setError(null);
    setSelected(null);
    setBusy(true);
    try {
      const r = await callApi<{ taskId: number }>('POST', '/api/settings/disks/list');
      if (!r.ok || r.body?.taskId === undefined) {
        setError(DISK_REQUEST_FAILED);
        return;
      }
      setListTaskId(r.body.taskId);
      setStep('disk');
    } catch {
      setError(DISK_REQUEST_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const run = async () => {
    if (selected?.key === null || selected === null) return;
    setError(null);
    setBusy(true);
    try {
      const r =
        selected.state === 'blank'
          ? await callApi<{ taskId: number; error?: string }>(
              'POST',
              '/api/settings/disks/format',
              {
                diskKey: selected.key,
                purpose,
                confirmModel: typed,
              },
            )
          : await callApi<{ taskId: number; error?: string }>('POST', '/api/settings/disks/mount', {
              diskKey: selected.key,
              purpose,
              fsUuid: selected.fsUuid,
            });
      if (r.status === 409) {
        setError(DISK_BUSY);
        return;
      }
      if (!r.ok || r.body?.taskId === undefined) {
        setError(DISK_REQUEST_FAILED);
        return;
      }
      setVisibleTries(0);
      setWorkTaskId(r.body.taskId);
      setStep('run');
    } catch {
      setError(DISK_REQUEST_FAILED);
    } finally {
      setBusy(false);
    }
  };

  const errorBox =
    error === null ? null : (
      <p className={shared.notice} data-tone="danger" role="alert">
        {error}
      </p>
    );

  return (
    <section className={shared.wizard} aria-labelledby={headingId}>
      <p className={shared.cardNote}>{DISK_WIZARD_LEAD}</p>

      {step === 'purpose' ? (
        <>
          <h3 id={headingId} className={shared.fieldLabel}>
            {DISK_PURPOSE_HEADING}
          </h3>
          <p className={shared.switchNote}>{DISK_PURPOSE_LEAD}</p>
          <ul className={shared.list}>
            {(['ring', 'archive'] as const).map((p) => (
              <li key={p} className={shared.listItem}>
                <label className={shared.optionCheck}>
                  <input
                    type="radio"
                    name="disk-purpose"
                    value={p}
                    checked={purpose === p}
                    onChange={() => {
                      setPurpose(p);
                    }}
                  />
                  <span className={shared.strong}>{purposeLabels[p]}</span>
                </label>
              </li>
            ))}
          </ul>
          {errorBox}
          <div className={shared.actions}>
            <button
              type="button"
              className={`${shared.button} ${shared.primary}`}
              disabled={busy}
              onClick={() => void detect()}
            >
              {DISK_NEXT}
            </button>
            <button type="button" className={shared.button} onClick={onClose}>
              {DISK_CLOSE}
            </button>
          </div>
        </>
      ) : null}

      {step === 'disk' ? (
        <>
          <h3 id={headingId} className={shared.fieldLabel}>
            {DISK_LIST_HEADING}
          </h3>
          {listTask === null || listTask.status === 'queued' || listTask.status === 'running' ? (
            <p className={shared.muted} role="status">
              {DISK_LIST_DETECTING}
            </p>
          ) : list === null ? (
            <p className={shared.notice} data-tone="danger" role="alert">
              {listTask.errorKind ? diskFailureText(listTask.errorKind) : DISK_LIST_FAILED}
            </p>
          ) : list.platform === 'wsl' ? (
            <p className={shared.notice} data-tone="warn">
              {DISK_LIST_WSL}
            </p>
          ) : (
            <>
              {list.blockReason === 'propagation' ? (
                <p className={shared.notice} data-tone="warn">
                  {DISK_LIST_PROPAGATION}
                </p>
              ) : null}
              {list.disks.length === 0 ? (
                <p className={shared.notice} data-tone="warn">
                  {DISK_LIST_EMPTY}
                </p>
              ) : (
                <ul className={shared.list}>
                  {list.disks.map((disk) => {
                    const usable = list.canMount && disk.state !== 'show' && disk.key !== null;
                    const id = `${disk.key ?? disk.device}:${disk.fsUuid ?? ''}`;
                    return (
                      <li key={id} className={shared.listItem}>
                        <label className={shared.optionCheck}>
                          <input
                            type="radio"
                            name="disk-candidate"
                            value={id}
                            checked={selected === disk}
                            disabled={!usable}
                            onChange={() => {
                              setSelected(disk);
                              setTyped('');
                            }}
                          />
                          <span>
                            <span className={usable ? shared.strong : shared.muted}>
                              {diskName(disk)}
                            </span>
                            <span className={shared.switchNote}>
                              {diskSpecText(disk)}・{diskStateText(disk)}
                              {disk.state === 'show' && disk.reason !== null
                                ? `：${diskReasonText(disk.reason)}`
                                : ''}
                            </span>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
          {errorBox}
          <div className={shared.actions}>
            <button
              type="button"
              className={`${shared.button} ${shared.primary}`}
              disabled={selected === null}
              onClick={() => {
                setError(null);
                setStep('confirm');
              }}
            >
              {DISK_NEXT}
            </button>
            <button
              type="button"
              className={shared.button}
              disabled={busy || listTask?.status === 'queued' || listTask?.status === 'running'}
              onClick={() => void detect()}
            >
              {DISK_LIST_RETRY}
            </button>
            <button
              type="button"
              className={shared.button}
              onClick={() => {
                setStep('purpose');
              }}
            >
              {DISK_BACK}
            </button>
          </div>
        </>
      ) : null}

      {step === 'confirm' && selected !== null ? (
        <>
          <h3 id={headingId} className={shared.fieldLabel}>
            {DISK_CONFIRM_HEADING}
          </h3>
          {selected.state === 'blank' ? (
            <>
              <p className={shared.notice} data-tone="warn">
                {DISK_CONFIRM_FORMAT_WARNING}
              </p>
              <p>
                <span className={shared.strong}>{diskName(selected)}</span>
                <span className={shared.switchNote}>
                  {' '}
                  {diskSpecText(selected)}（シリアル番号 {selected.serial}）
                </span>
              </p>
              <label className={shared.field} htmlFor={confirmId}>
                <span className={shared.fieldLabel}>
                  {selected.model === '' ? DISK_CONFIRM_SERIAL_LABEL : DISK_CONFIRM_MODEL_LABEL}
                </span>
                <input
                  id={confirmId}
                  className={shared.input}
                  type="text"
                  autoComplete="off"
                  maxLength={128}
                  value={typed}
                  onChange={(event) => {
                    setTyped(event.target.value);
                  }}
                />
              </label>
            </>
          ) : (
            <p>
              {diskConfirmMountText(purposeLabels[purpose])}
              <span className={shared.switchNote}>
                {' '}
                {diskName(selected)}・{diskSpecText(selected)}
              </span>
            </p>
          )}
          {errorBox}
          <div className={shared.actions}>
            <button
              type="button"
              className={`${shared.button} ${shared.primary}`}
              disabled={
                busy || (selected.state === 'blank' && !diskConfirmMatches(selected, typed))
              }
              onClick={() => void run()}
            >
              {selected.state === 'blank' ? DISK_CONFIRM_FORMAT_BUTTON : DISK_CONFIRM_MOUNT_BUTTON}
            </button>
            <button
              type="button"
              className={shared.button}
              onClick={() => {
                setStep('disk');
              }}
            >
              {DISK_BACK}
            </button>
          </div>
        </>
      ) : null}

      {step === 'run' ? (
        <>
          <h3 id={headingId} className={shared.fieldLabel}>
            {DISK_RUN_HEADING}
          </h3>
          {error === null ? (
            <>
              <p className={shared.muted} role="status">
                {diskRunText(
                  mounted === null ? 'work' : 'register',
                  workTask?.progress ?? probeTask?.progress ?? null,
                )}
              </p>
              <p className={shared.switchNote}>{DISK_RUN_NOTE}</p>
            </>
          ) : (
            <>
              {errorBox}
              <div className={shared.actions}>
                <button
                  type="button"
                  className={shared.button}
                  onClick={() => {
                    setWorkTaskId(null);
                    setProbeTaskId(null);
                    setMounted(null);
                    void detect();
                  }}
                >
                  {DISK_LIST_RETRY}
                </button>
                <button type="button" className={shared.button} onClick={onClose}>
                  {DISK_CLOSE}
                </button>
              </div>
            </>
          )}
        </>
      ) : null}

      {step === 'done' && mounted !== null ? (
        <>
          <h3 id={headingId} className={shared.fieldLabel}>
            {DISK_DONE_HEADING}
          </h3>
          <p className={shared.notice} data-tone="ok" role="status">
            {diskDoneText(
              `${purposeLabels[purpose]}（${mounted.containerPath.split('/').at(-1) ?? ''}）`,
              mounted.totalBytes,
            )}
          </p>
          {purpose === 'ring' ? (
            <p className={shared.cardNote}>
              {DISK_RING_NEXT}
              <Link href="/settings/recording">{DISK_RING_LINK}</Link>
            </p>
          ) : null}
          <div className={shared.actions}>
            <button type="button" className={shared.button} onClick={onClose}>
              {DISK_CLOSE}
            </button>
          </div>
        </>
      ) : null}
    </section>
  );
}
