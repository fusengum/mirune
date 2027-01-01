/**
 * バックアップ先の追加の枠。置き場所の直下のフォルダーを録画サーバーに確かめてもらい、選択したフォルダーを追加する。
 *
 * 1. 開くとフォルダーの確認（`probe-export`の作業）を頼み、終わったら一覧を出す（「フォルダーを再確認する」で頼み直す）
 * 2. 名前、対象、中身、フォルダーの形、すでにある番組をコピーするかを選択する
 * 3. 「確認して追加」で、コピーする番組の本数と大きさ、注意を確認のダイアログに出す
 * 4. 追加を頼む（`add-export`の作業）。録画サーバーがフォルダーを確かめ直し、目印を書いて登録する
 *
 * @see docs/design/export.md §8.1
 * @module
 */
'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { ExportFolder, SetupTaskView } from '@mirune/shared/domain';
import { EXPORT_TARGET_NAME_MAX } from '@mirune/shared/domain';
import {
  ACTION_LABELS,
  ADDED_TEXT,
  ADDING_TEXT,
  ADD_CONFIRM_LABEL,
  ADD_CONFIRM_TITLE,
  ALL_SCOPE_NOTICE,
  CONTENT_LABELS,
  ESTIMATE_FAILED_TEXT,
  EXISTING_LABEL,
  EXISTING_SKIP_TEXT,
  FIELD_LABELS,
  LAYOUT_LABELS,
  NO_FOLDERS_TEXT,
  NO_UNREGISTERED_TEXT,
  OTHER_MIRUNE_TEXT,
  ROOT_PATH_LABEL,
  RUNBOOK_TEXT,
  SCAN_FAILED_TEXT,
  SCANNING_TEXT,
  SCOPE_LABELS,
  UNAVAILABLE_TEXT,
  UNMOUNTED_TEXT,
  addFailedText,
  existingCopyText,
  folderNote,
  folderSelectable,
} from '../../../lib/export-messages';
import { callApi, isTaskActive, useSetupTask } from '../../setup/api';
import { ConfirmDialog } from '../ConfirmDialog';
import shared from '../Settings.module.css';
import local from './Export.module.css';
import {
  type ExportTargetFieldValues,
  ExportTargetFields,
  nameProblem,
} from './ExportTargetFields';

/** 追加の結果などを知らせる文。`null`は何も出さない */
export type ExportNotice = { tone: 'ok' | 'warn' | 'danger'; text: string } | null;

/** 新しいバックアップ先の初めの値（管理コマンドの既定と同じ） */
const DEFAULTS: Omit<ExportTargetFieldValues, 'name'> = {
  scope: 'kept',
  content: 'converted',
  fallback: true,
  layout: 'series',
};

/** 確認のダイアログに出すもの */
interface Confirming {
  folder: ExportFolder;
  lines: string[];
}

/** バックアップ先の追加の枠を表示する */
export function ExportAddForm({
  storeMode,
  rootPath,
  onAdded,
  onClose,
}: {
  /** 番組の残し方 */
  storeMode: 'convert' | 'dr';
  /** 置き場所の、録画サーバーの上でのパス。分からなければnull */
  rootPath: string | null;
  /** 追加が済んだときに呼ぶ（結果の文を渡す） */
  onAdded: (notice: ExportNotice) => void;
  /** 枠を閉じる */
  onClose: () => void;
}) {
  const [scanId, setScanId] = useState<number | null>(null);
  const [scanError, setScanError] = useState(false);
  const [folders, setFolders] = useState<ExportFolder[] | null>(null);
  const [available, setAvailable] = useState(true);
  const [dir, setDir] = useState<string | null>(null);
  const [values, setValues] = useState<ExportTargetFieldValues>({ name: '', ...DEFAULTS });
  const [existing, setExisting] = useState(true);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [addId, setAddId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<ExportNotice>(null);
  const legendId = useId();
  const started = useRef(false);
  const section = useRef<HTMLElement>(null);

  const scanTask = useSetupTask(scanId, null, {
    intervalMs: 1500,
    onFinished: (task: SetupTaskView) => {
      if (task.status !== 'done' || task.result?.kind !== 'probe-export') {
        setScanError(true);
        return;
      }
      setAvailable(task.result.available);
      setFolders(task.result.folders);
      // 選択していたフォルダーが選択できなくなったら外す
      const still = task.result.folders.find((f) => f.dir === dir);
      if (still === undefined || !folderSelectable(still)) setDir(null);
    },
  });
  const addTask = useSetupTask(addId, null, {
    intervalMs: 1500,
    onFinished: (task: SetupTaskView) => {
      setAddId(null);
      if (task.status === 'done' && task.result?.kind === 'add-export') {
        onAdded({ tone: 'ok', text: ADDED_TEXT });
        return;
      }
      setNotice({ tone: 'danger', text: addFailedText(task.errorKind) });
    },
  });

  const scan = async () => {
    setScanError(false);
    setNotice(null);
    const result = await callApi<{ taskId: number }>('POST', '/api/settings/export/scan').catch(
      () => null,
    );
    if (result?.body?.taskId === undefined || !result.ok) {
      setScanError(true);
      return;
    }
    setScanId(result.body.taskId);
  };

  // 枠を開いたら1回だけ確認を頼み、枠を画面に入れる（カードの並びの下に開くため）
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    section.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    void scan();
  }, []);

  const pick = (folder: ExportFolder) => {
    setDir(folder.dir);
    setNotice(null);
    // 名前が空か、前のフォルダー名のままなら、フォルダー名を入れる
    setValues((prev) =>
      prev.name.trim() === '' || folders?.some((f) => f.dir === prev.name)
        ? { ...prev, name: folder.dir.slice(0, EXPORT_TARGET_NAME_MAX) }
        : prev,
    );
  };

  const selected = folders?.find((f) => f.dir === dir) ?? null;
  const scanning = isTaskActive(scanTask) || (scanId === null && !scanError && folders === null);
  const adding = addId !== null || isTaskActive(addTask);
  const locked = busy || adding;
  const canConfirm = selected !== null && nameProblem(values.name) === null && !locked;

  const openConfirm = async () => {
    if (selected === null) return;
    setBusy(true);
    setNotice(null);
    try {
      const lines: string[] = [];
      if (existing) {
        const estimate = await callApi<{ programs: number; bytes: number }>(
          'POST',
          '/api/settings/export/estimate',
          { scope: values.scope, content: values.content, fallback: values.fallback },
        ).catch(() => null);
        if (estimate?.ok !== true || estimate.body === null) {
          setNotice({ tone: 'danger', text: ESTIMATE_FAILED_TEXT });
          return;
        }
        lines.push(existingCopyText(values.scope, estimate.body.programs, estimate.body.bytes));
      } else {
        lines.push(EXISTING_SKIP_TEXT);
      }
      if (values.scope === 'all') lines.push(ALL_SCOPE_NOTICE);
      if (selected.marker === 'other') lines.push(OTHER_MIRUNE_TEXT);
      if (selected.sameFs) lines.push(UNMOUNTED_TEXT);
      setConfirming({ folder: selected, lines });
    } finally {
      setBusy(false);
    }
  };

  const add = async (folder: ExportFolder) => {
    setBusy(true);
    try {
      const result = await callApi<{ taskId: number }>('POST', '/api/settings/export/targets', {
        ...values,
        name: values.name.trim(),
        dir: folder.dir,
        existing,
        acceptUnmounted: folder.sameFs,
        acceptOtherMirune: folder.marker === 'other',
      }).catch(() => null);
      setConfirming(null);
      if (result?.body?.error === 'registered') {
        setNotice({ tone: 'danger', text: addFailedText('export_registered') });
        return;
      }
      if (result?.ok !== true || result.body?.taskId === undefined) {
        setNotice({ tone: 'danger', text: addFailedText(null) });
        return;
      }
      setAddId(result.body.taskId);
    } finally {
      setBusy(false);
    }
  };

  const selectable = folders?.filter(folderSelectable) ?? [];
  return (
    <section ref={section} className={shared.card} aria-labelledby="export-add-heading">
      <h2 id="export-add-heading" className={shared.cardTitle}>
        {ACTION_LABELS.add}
      </h2>

      <fieldset className={local.folders} aria-labelledby={legendId} disabled={locked}>
        <span id={legendId} className={shared.fieldLabel}>
          {FIELD_LABELS.folder}
        </span>
        {scanning ? (
          <p className={shared.muted} role="status">
            {SCANNING_TEXT}
          </p>
        ) : scanError ? (
          <p className={shared.notice} data-tone="danger" role="alert">
            {SCAN_FAILED_TEXT}
          </p>
        ) : !available ? (
          <p className={shared.notice} data-tone="warn">
            {UNAVAILABLE_TEXT}
          </p>
        ) : folders === null || folders.length === 0 ? (
          <div className={shared.notice} data-tone="warn">
            <p>{NO_FOLDERS_TEXT}</p>
            {rootPath === null ? null : (
              <p>
                {ROOT_PATH_LABEL}：<span className={local.path}>{rootPath}</span>
              </p>
            )}
            <p>{RUNBOOK_TEXT}</p>
          </div>
        ) : (
          <ul className={shared.list}>
            {folders.map((folder) => {
              const enabled = folderSelectable(folder);
              return (
                <li key={folder.dir} className={shared.listItem}>
                  <label className={shared.optionCheck}>
                    <input
                      type="radio"
                      name="export-folder"
                      value={folder.dir}
                      checked={dir === folder.dir}
                      disabled={!enabled}
                      onChange={() => {
                        pick(folder);
                      }}
                    />
                    <span>
                      <span className={`${local.path} ${enabled ? shared.strong : shared.muted}`}>
                        {folder.dir}
                      </span>
                      <span className={shared.switchNote}>{folderNote(folder)}</span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        {!scanning &&
        available &&
        folders !== null &&
        folders.length > 0 &&
        selectable.length === 0 ? (
          <p className={shared.cardNote}>
            {NO_UNREGISTERED_TEXT}
            {RUNBOOK_TEXT}
          </p>
        ) : null}
        {selected?.sameFs === true ? (
          <p className={shared.notice} data-tone="warn">
            {UNMOUNTED_TEXT}
          </p>
        ) : null}
        {selected?.marker === 'other' ? (
          <p className={shared.notice} data-tone="warn">
            {OTHER_MIRUNE_TEXT}
          </p>
        ) : null}
        <div className={shared.actions}>
          <button
            type="button"
            className={shared.button}
            disabled={scanning || locked}
            aria-busy={scanning}
            onClick={() => {
              void scan();
            }}
          >
            {ACTION_LABELS.rescan}
          </button>
        </div>
      </fieldset>

      <ExportTargetFields
        values={values}
        storeMode={storeMode}
        disabled={locked}
        onChange={setValues}
      />

      <label className={shared.optionCheck}>
        <input
          type="checkbox"
          checked={existing}
          disabled={locked}
          onChange={(event) => {
            setExisting(event.target.checked);
          }}
        />
        <span>{EXISTING_LABEL}</span>
      </label>

      {adding ? (
        <p className={shared.notice} role="status">
          {ADDING_TEXT}
        </p>
      ) : null}
      {notice === null ? null : (
        <p className={shared.notice} data-tone={notice.tone} role="alert">
          {notice.text}
        </p>
      )}

      <div className={shared.actions}>
        <button
          type="button"
          className={`${shared.button} ${shared.primary}`}
          disabled={!canConfirm}
          aria-busy={busy}
          onClick={() => {
            void openConfirm();
          }}
        >
          {ACTION_LABELS.addConfirm}
        </button>
        <button type="button" className={shared.button} disabled={locked} onClick={onClose}>
          {ACTION_LABELS.cancel}
        </button>
      </div>

      <ConfirmDialog
        open={confirming !== null}
        title={ADD_CONFIRM_TITLE}
        items={
          confirming === null
            ? []
            : [
                `${FIELD_LABELS.name}：${values.name.trim()}`,
                `${FIELD_LABELS.folder}：${confirming.folder.dir}`,
                `${FIELD_LABELS.scope}：${SCOPE_LABELS[values.scope]}`,
                `${FIELD_LABELS.content}：${CONTENT_LABELS[values.content]}`,
                `${FIELD_LABELS.layout}：${LAYOUT_LABELS[values.layout]}`,
              ]
        }
        lines={confirming?.lines ?? []}
        confirmLabel={ADD_CONFIRM_LABEL}
        cancelLabel={ACTION_LABELS.cancel}
        busy={busy}
        onConfirm={() => {
          if (confirming !== null) void add(confirming.folder);
        }}
        onCancel={() => {
          setConfirming(null);
        }}
      />
    </section>
  );
}
