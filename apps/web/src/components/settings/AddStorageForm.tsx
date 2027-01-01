/**
 * 保存先の追加フォーム。
 *
 * 保存先のパスを入力して「確認して登録」を押すと、録画サーバーがディレクトリを作り、書けるかと容量を測って、確認が済んだものだけを登録する。初期設定の保存先の手順と、設定の「保存先と自動削除」が同じ部品を使用する。
 *
 * @module
 */
'use client';

import { useId, useState } from 'react';
import type { SetupTaskView } from '@mirune/shared/domain';
import {
  SAVE_FAILED_TEXT,
  STORAGE_ADDED_TEXT,
  STORAGE_DUPLICATE_TEXT,
  STORAGE_PROBE_FAILED_TEXT,
  storageNotWritableText,
  storagePathOutsideText,
} from '../../lib/setup-messages';
import { callApi, isTaskActive, useSetupTask } from '../setup/api';
import { type MachineApi, machineApiPaths } from './machine-api';
import shared from './Settings.module.css';

/** 追加の結果などを知らせるバナー。`null`は何も出さない */
export type Notice = { tone: 'ok' | 'danger' | 'warn'; text: string } | null;

/**
 * 保存先を1つ追加するフォーム。入力したパスを録画サーバーで確認し、書けるときだけ登録する。
 */
export function AddStorageForm({
  api,
  kind,
  root,
  askName = false,
  disabled = false,
  takenPaths = [],
  onAdded,
  setNotice,
}: {
  /** どちらの画面か（初期設定の途中か、設定画面か）。APIの先が変わる */
  api: MachineApi;
  /** 追加する保存先の種類（`ring`は全録の録画先、`archive`は残す番組の保存先） */
  kind: 'ring' | 'archive';
  /** パスの入力欄の初めの値の元になる、保存先の親のディレクトリ */
  root: string;
  /** 名前の入力を出すか（設定画面。初期設定は種類とパスから決める） */
  askName?: boolean;
  /** 入力と登録を止める */
  disabled?: boolean;
  /** 登録済みのパス。入力欄の初めの値を、これと重ならないものにする */
  takenPaths?: readonly string[];
  /** 登録が済んだときに呼ぶ */
  onAdded: () => void;
  /** 結果のバナーを出す */
  setNotice: (n: Notice) => void;
}) {
  const [path, setPath] = useState(() => {
    const base = `${root.replace(/\/+$/, '')}/main`;
    const taken = new Set(takenPaths.map((p) => p.replace(/\/+$/, '')));
    if (!taken.has(base)) return base;
    for (let n = 2; n < 100; n += 1) if (!taken.has(`${base}${n}`)) return `${base}${n}`;
    return base;
  });
  const paths = machineApiPaths(api);
  const [displayName, setDisplayName] = useState('');
  const [taskId, setTaskId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const task = useSetupTask(taskId, null, {
    onFinished: (finished: SetupTaskView) => {
      void register(finished);
    },
  });

  const register = async (finished: SetupTaskView) => {
    if (finished.status !== 'done' || finished.result?.kind !== 'probe-storage') {
      setNotice({ tone: 'danger', text: STORAGE_PROBE_FAILED_TEXT });
      setTaskId(null);
      return;
    }
    if (!finished.result.writable) {
      setNotice({
        tone: 'danger',
        text: storageNotWritableText(finished.result.notWritableReason),
      });
      setTaskId(null);
      return;
    }
    const result = await callApi('POST', paths.storages, {
      kind,
      path: path.trim(),
      taskId: finished.id,
      ...(displayName.trim() === '' ? {} : { displayName: displayName.trim() }),
    }).catch(() => null);
    setTaskId(null);
    if (!result?.ok) {
      setNotice({
        tone: 'danger',
        text: result?.body?.error === 'duplicate' ? STORAGE_DUPLICATE_TEXT : SAVE_FAILED_TEXT,
      });
      return;
    }
    setNotice({ tone: 'ok', text: STORAGE_ADDED_TEXT });
    onAdded();
  };

  const probe = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await callApi<{ taskId: number }>('POST', paths.probe, {
        kind,
        path: path.trim(),
      });
      if (!result.ok || result.body?.taskId === undefined) {
        setNotice({ tone: 'danger', text: STORAGE_PROBE_FAILED_TEXT });
        return;
      }
      setTaskId(result.body.taskId);
    } catch {
      setNotice({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  // 確認に進めない理由。入力欄の下に出し、ボタンを選択できなくする
  const trimmedRoot = root.replace(/\/+$/, '');
  const normalized = path.trim().replace(/\/+$/, '');
  const pathProblem = !normalized.startsWith(trimmedRoot)
    ? storagePathOutsideText(trimmedRoot)
    : takenPaths.some((p) => p.replace(/\/+$/, '') === normalized)
      ? STORAGE_DUPLICATE_TEXT
      : null;
  const problemId = useId();
  const locked = busy || disabled || isTaskActive(task);
  return (
    <div className={shared.fieldRow}>
      {askName ? (
        <label className={shared.field}>
          <span className={shared.fieldLabel}>保存先の名前（任意）</span>
          <input
            className={shared.input}
            type="text"
            maxLength={40}
            value={displayName}
            disabled={locked}
            placeholder="例：録画用HDD"
            onChange={(event) => {
              setDisplayName(event.target.value);
            }}
          />
        </label>
      ) : null}
      <label className={shared.field} style={{ flex: '1 1 20em' }}>
        <span className={shared.fieldLabel}>置き場所（{root} の下）</span>
        <input
          className={shared.input}
          type="text"
          value={path}
          disabled={locked}
          aria-invalid={pathProblem !== null}
          aria-describedby={pathProblem === null ? undefined : problemId}
          onChange={(event) => {
            setPath(event.target.value);
          }}
        />
        {pathProblem === null ? null : (
          <span id={problemId} className={`${shared.cardNote} ${shared.danger}`}>
            {pathProblem}
          </span>
        )}
      </label>
      <div className={shared.actions}>
        <button
          type="button"
          className={`${shared.button} ${shared.primary}`}
          disabled={locked || pathProblem !== null}
          aria-busy={busy || isTaskActive(task)}
          onClick={() => {
            void probe();
          }}
        >
          {isTaskActive(task) ? '確認中…' : '確認して登録'}
        </button>
      </div>
    </div>
  );
}
