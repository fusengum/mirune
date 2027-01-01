/**
 * 画面からの更新の進み具合と結果。「Miruneの更新」（`/settings/update`）で使う。
 *
 * 2秒ごとに実行の作業（`GET /api/settings/update/apply?id=`）を読む。本体の再作成の間（webが数十秒停止する）に読めなければ
 * 「再起動中」を表示して読み直しを続け、5分続けて読めなければ端末での確認を案内する。終わったら`GET /api/version`の
 * ビルドを確かめ、変わっていれば結果を表示する前に画面を1回だけ読み込み直す（docs/design/release-update.md §7.3）。
 * 元のバージョンへの復元（update-rollback）も同じ形で表示する。復元でデータベースを戻す間も、webは停止する。
 * 更新がwebの応答しないために自動で復元されたときは、その結果を表示する（docs/design/release-update.md §8.1）。
 * 変換の完了の待機の間は、待機中である旨と残りの目安、「待機せずに続行する」を表示する
 * （`POST /api/settings/update/skip-convert-wait`。変換中の番組は中断し、更新のあとに最初から変換し直す）。
 *
 * @see docs/design/release-update.md §7.3・§7.6
 * @module
 */

'use client';

import { useEffect, useRef, useState } from 'react';
import { APP_BUILD, UPDATE_POLL_MS, UPDATE_UNREACHABLE_MS, isNewBuild } from '../../lib/app-update';
import {
  AUTO_ROLLBACK_DATABASE_NOTE,
  CANCEL_LABEL,
  CONVERT_SKIP_CONFIRM_TEXT,
  CONVERT_SKIP_CONFIRM_TITLE,
  CONVERT_SKIP_FAILED_TEXT,
  CONVERT_SKIP_LABEL,
  CONVERT_SKIP_REQUESTED_TEXT,
  CONVERT_SKIP_START_LABEL,
  ROLLBACK_FAILED_GUIDE,
  ROLLBACK_FAILED_TEXT,
  ROLLBACK_RUNNING_TITLE,
  UNREACHABLE_GUIDE,
  UNREACHABLE_TEXT,
  UPDATE_FAILED_TEXT,
  UPDATE_INTERRUPTED_TEXT,
  UPDATE_LOG_LABEL,
  UPDATE_RUNNING_TITLE,
  UPDATE_STEPS_TITLE,
  WEB_RESTARTING_TEXT,
  autoRolledBackText,
  convertWaitingText,
  rolledBackText,
  rolledBackWithWarningsText,
  stepLabel,
  stoppedAtText,
  updatedText,
  updatedWithWarningsText,
} from '../../lib/release-messages';
import { isWaitingConvert } from '@mirune/shared/domain';
import type { UpdateTaskView } from '../../lib/update-requests';
import { callApi } from '../setup/api';
import styles from './Settings.module.css';

/** 段の表示の1行。同じ表示の段は1つにまとめる */
export interface StepRow {
  label: string;
  state: 'running' | 'done' | 'failed';
}

/**
 * 進み具合の段を、表示の行にまとめる（始まった順。同じ表示の段は1つにし、実行中・失敗を優先する）
 *
 * @param task 実行の作業
 * @returns 表示の行
 */
export function stepRows(task: UpdateTaskView): StepRow[] {
  const rows: StepRow[] = [];
  for (const step of task.progress.steps ?? []) {
    const label = stepLabel(step.key);
    if (label === null) continue;
    const found = rows.find((r) => r.label === label);
    if (found === undefined) rows.push({ label, state: step.state });
    else if (step.state !== 'done') found.state = step.state;
    else if (found.state === 'running') found.state = 'done';
  }
  return rows;
}

/** 段の状態の表示 */
const STATE_TEXT: Record<StepRow['state'], string> = {
  running: '実行中',
  done: '完了',
  failed: '失敗',
};

/**
 * 変換の完了の待機の間の表示と「待機せずに続行する」。続行する前に、変換中の番組がどうなるかを確認する
 */
export function ConvertWaitControl({
  taskId,
  active,
  etaSec,
  requested,
}: {
  /** 実行の作業の番号 */
  taskId: number;
  /** 変換中の番組の数。分からなければnull */
  active: number | null;
  /** 変換中の番組のうち最も長い残りの目安（秒）。分からなければnull */
  etaSec: number | null;
  /** すでに続行を依頼している */
  requested: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const skip = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await callApi('POST', '/api/settings/update/skip-convert-wait', { taskId });
      if (r.ok) {
        setSent(true);
        setConfirming(false);
      } else setError(CONVERT_SKIP_FAILED_TEXT);
    } catch {
      setError(CONVERT_SKIP_FAILED_TEXT);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.notice} role="status">
      <p>{convertWaitingText(active, etaSec)}</p>
      {requested || sent ? (
        <p>{CONVERT_SKIP_REQUESTED_TEXT}</p>
      ) : confirming ? (
        <>
          <p className={styles.strong}>{CONVERT_SKIP_CONFIRM_TITLE}</p>
          <p>{CONVERT_SKIP_CONFIRM_TEXT}</p>
          <div className={styles.actions}>
            <button
              type="button"
              className={`${styles.button} ${styles.primary}`}
              disabled={busy}
              aria-busy={busy}
              onClick={() => void skip()}
            >
              {CONVERT_SKIP_START_LABEL}
            </button>
            <button
              type="button"
              className={styles.button}
              onClick={() => {
                setConfirming(false);
              }}
            >
              {CANCEL_LABEL}
            </button>
          </div>
        </>
      ) : (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.button}
            onClick={() => {
              setConfirming(true);
            }}
          >
            {CONVERT_SKIP_LABEL}
          </button>
        </div>
      )}
      {error === null ? null : (
        <p className={styles.danger} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** 進み具合と結果の表示（状態は呼び出し側が持つ） */
export function UpdateProgressView({
  task,
  restarting,
  unreachable,
  hideTitle = false,
}: {
  /** 実行の作業（最後に読めたもの） */
  task: UpdateTaskView;
  /** 本体の再作成の間で、作業を読めない */
  restarting: boolean;
  /** 5分続けて読めない */
  unreachable: boolean;
  /** 実行中の題（「Miruneを更新中」）を表示しない（呼び出し側が大きく表示している） */
  hideTitle?: boolean;
}) {
  const rows = stepRows(task);
  const finished = task.status === 'done' || task.status === 'failed';
  const result = task.result;
  const version = task.version ?? task.progress.toVersion ?? '';
  const failedRow = rows.find((r) => r.state === 'failed') ?? null;
  const rollback = task.kind === 'update-rollback';
  // 更新が失敗し、webが応答しなかったため自動で元のバージョンに復元した
  const autoRolledBack = !rollback && result?.outcome === 'failed' && result.rolledBack === true;
  const doneText = rollback ? rolledBackText(task.version) : updatedText(version);

  return (
    <div className={styles.wizard}>
      {finished || hideTitle ? null : (
        <p className={styles.strong}>{rollback ? ROLLBACK_RUNNING_TITLE : UPDATE_RUNNING_TITLE}</p>
      )}
      {restarting && !finished ? (
        <p className={styles.notice} data-tone="warn" role="status">
          {WEB_RESTARTING_TEXT}
        </p>
      ) : null}
      {!finished && !restarting && isWaitingConvert(task) ? (
        <ConvertWaitControl
          taskId={task.id}
          active={task.progress.convertWait?.active ?? null}
          etaSec={task.progress.convertWait?.etaSec ?? null}
          requested={task.skipConvertWait}
        />
      ) : null}
      {unreachable && !finished ? (
        <div className={styles.notice} data-tone="danger" role="alert">
          <p>{UNREACHABLE_TEXT}</p>
          <p>{UNREACHABLE_GUIDE}</p>
        </div>
      ) : null}
      {finished && result !== null && result.outcome === 'done' ? (
        <p className={styles.notice} data-tone="ok" role="status">
          {doneText}
        </p>
      ) : null}
      {finished && result !== null && result.outcome === 'warning' ? (
        <div className={styles.notice} data-tone="warn" role="status">
          <p>
            {rollback
              ? rolledBackWithWarningsText(result.warnings?.length ?? 0)
              : updatedWithWarningsText(result.warnings?.length ?? 0)}
          </p>
          {(result.warnings ?? []).length === 0 ? null : (
            <ul>
              {(result.warnings ?? []).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      {finished && autoRolledBack ? (
        <div className={styles.notice} data-tone="warn" role="alert">
          <p>{autoRolledBackText(result.rolledBackTo ?? null)}</p>
          {result.databaseRestored === true ? <p>{AUTO_ROLLBACK_DATABASE_NOTE}</p> : null}
          {task.error === null ? null : <p>{task.error}</p>}
        </div>
      ) : null}
      {finished && !autoRolledBack && (result === null || result.outcome === 'failed') ? (
        <div className={styles.notice} data-tone="danger" role="alert">
          <p>
            {result?.reason === 'update_interrupted'
              ? UPDATE_INTERRUPTED_TEXT
              : rollback
                ? ROLLBACK_FAILED_TEXT
                : UPDATE_FAILED_TEXT}
          </p>
          {stoppedAtText(failedRow?.label ?? null) === null ? null : (
            <p>{stoppedAtText(failedRow?.label ?? null)}</p>
          )}
          {task.error === null ? null : <p>{task.error}</p>}
          {rollback ? <p>{ROLLBACK_FAILED_GUIDE}</p> : null}
        </div>
      ) : null}
      {rows.length === 0 ? null : (
        <section aria-label={UPDATE_STEPS_TITLE}>
          <h3 className={styles.fieldLabel}>{UPDATE_STEPS_TITLE}</h3>
          <ol className={styles.list}>
            {rows.map((row) => (
              <li key={row.label} className={styles.listItem}>
                <span className={styles.listBody}>{row.label}</span>
                <span
                  className={
                    row.state === 'failed'
                      ? styles.danger
                      : row.state === 'running'
                        ? styles.strong
                        : styles.muted
                  }
                >
                  {STATE_TEXT[row.state]}
                </span>
              </li>
            ))}
          </ol>
        </section>
      )}
      {finished && result?.logTail !== undefined && result.logTail !== '' ? (
        <details className={styles.details}>
          <summary className={styles.summary}>{UPDATE_LOG_LABEL}</summary>
          <pre className="whitespace-pre-wrap break-words text-small">{result.logTail}</pre>
        </details>
      ) : null}
    </div>
  );
}

/**
 * 再読み込みの印の鍵（同じ作業で1回のみ読み込み直す）
 *
 * @param id 作業の番号
 * @returns sessionStorageの鍵
 */
const reloadKey = (id: number) => `mirune.update-reloaded.${String(id)}`;

/** 更新の進み具合。終わるまで読み続け、終わったら終わった作業を渡して`onFinished`を呼ぶ */
export function UpdateProgress({
  taskId,
  initial,
  onFinished,
  hideTitle = false,
}: {
  /** 実行の作業の番号 */
  taskId: number;
  /** サーバーで読んだ作業（なければnull） */
  initial: UpdateTaskView | null;
  /** 終わった（呼び出し側は結果を表示し、画面の状態を読み直す） */
  onFinished?: (task: UpdateTaskView) => void;
  /** 実行中の題を表示しない */
  hideTitle?: boolean;
}) {
  const [task, setTask] = useState<UpdateTaskView | null>(initial?.id === taskId ? initial : null);
  const [failingSince, setFailingSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // 最初から終わっている作業（開き直したときの前回の結果）は読み直さない
  const [startedFinished] = useState(
    () => initial?.id === taskId && (initial.status === 'done' || initial.status === 'failed'),
  );
  const onFinishedRef = useRef(onFinished);
  useEffect(() => {
    onFinishedRef.current = onFinished;
  });

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = async (next: UpdateTaskView) => {
      // webが置き換わっていれば、結果を表示する前に1回だけ読み込み直す（新しい画面のscriptで結果を表示する）
      const v = await callApi<{ build?: string }>('GET', '/api/version').catch(() => null);
      const build = v?.ok === true ? (v.body?.build ?? null) : null;
      if (
        isNewBuild(build, APP_BUILD) &&
        window.sessionStorage.getItem(reloadKey(next.id)) === null
      ) {
        window.sessionStorage.setItem(reloadKey(next.id), '1');
        window.location.reload();
        return;
      }
      if (!stopped) onFinishedRef.current?.(next);
    };
    const tick = async () => {
      const r = await callApi<UpdateTaskView>(
        'GET',
        `/api/settings/update/apply?id=${String(taskId)}`,
      ).catch(() => null);
      if (stopped) return;
      const next = r?.ok === true ? r.body : null;
      if (next === null) {
        setFailingSince((since) => since ?? Date.now());
        setNow(Date.now());
      } else {
        setFailingSince(null);
        setTask(next);
        if (next.status === 'done' || next.status === 'failed') {
          void finish(next);
          return;
        }
      }
      timer = setTimeout(() => void tick(), UPDATE_POLL_MS);
    };
    if (startedFinished) return undefined;
    void tick();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [taskId, startedFinished]);

  if (task === null) return null;
  const last = task.progress.steps?.at(-1)?.key;
  const restarting =
    failingSince !== null &&
    (task.progress.phase === 'restarting' || last === 'recreate' || last === 'db-restore');
  const unreachable = failingSince !== null && now - failingSince >= UPDATE_UNREACHABLE_MS;
  return (
    <UpdateProgressView
      task={task}
      restarting={restarting}
      unreachable={unreachable}
      hideTitle={hideTitle}
    />
  );
}
