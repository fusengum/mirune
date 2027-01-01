/**
 * 「保存先と自動削除」の、保存先の追加と名前の変更。
 *
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  DISK_ADD_BUTTON,
  DISK_ADVANCED_LEAD,
  DISK_ADVANCED_SUMMARY,
  DISK_WSL_NOTE,
} from '../../lib/disk-messages';
import {
  STORAGE_ADD_LEAD,
  STORAGE_ADD_NOTE,
  STORAGE_NAME_LABEL,
  STORAGE_RENAME_BUTTON,
  STORAGE_RENAME_NOTE,
  STORAGE_RENAMED_TEXT,
  STORAGE_RENAME_FAILED_TEXT,
} from '../../lib/machines-messages';
import type { RecordingSettings, SettingsStorage } from '../../lib/settings-recording';
import { storageKindLabels, storageLabels } from '../../lib/storage-label';
import { callApi } from '../setup/api';
import { AddStorageForm, type Notice } from './AddStorageForm';
import { DiskWizard } from './DiskWizard';
import styles from './Settings.module.css';

/**
 * 設定画面「保存先と自動削除」の、保存先の追加と名前の変更を表示する。ふだんはボタンのみを出し、押した方の欄を開く。
 * 追加は、このマシンのディスクのウィザード（`DiskWizard`。docs/design/disk-wizard.md §7）と、詳細設定のパスの入力。
 * パスの入力は初期設定と同じAPIで、保存先の確認（作って容量を測る）が済んだものだけを登録する。
 * 保存先は全録の設定（mirakc）には関わらないので、反映の確認はない。
 */
export function StoragesEditor({
  settings,
  roots,
  disk,
  disabled = false,
}: {
  /** 登録済みの保存先を含む設定 */
  settings: RecordingSettings;
  /** 保存先の追加の入力欄に初めから入れる、全録（ring）と残す番組（archive）のディレクトリ */
  roots: { ring: string; archive: string };
  /** ディスクの追加：録画サーバーがWSL2か（ウィザードの代わりに案内を出す）と、実行中の作業 */
  disk: { wsl: boolean; active: { taskId: number; purpose: 'ring' | 'archive' } | null };
  /** trueなら操作できない。既定はfalse */
  disabled?: boolean;
}) {
  const router = useRouter();
  const [notice, setNotice] = useState<Notice>(null);
  const [open, setOpen] = useState<'add' | 'rename' | null>(disk.active === null ? null : 'add');
  const kindLabels = storageKindLabels(settings.storeMode);
  const defaults = storageLabels(
    settings.storages.map((s) => ({ ...s, displayName: null })),
    settings.storeMode,
  );
  const toggle = (next: 'add' | 'rename') => {
    setNotice(null);
    setOpen((prev) => (prev === next ? null : next));
  };

  return (
    <>
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.button}
          aria-expanded={open === 'add'}
          disabled={disabled}
          onClick={() => {
            toggle('add');
          }}
        >
          {DISK_ADD_BUTTON}
        </button>
        <button
          type="button"
          className={styles.button}
          aria-expanded={open === 'rename'}
          disabled={disabled || settings.storages.length === 0}
          onClick={() => {
            toggle('rename');
          }}
        >
          {STORAGE_RENAME_BUTTON}
        </button>
      </div>
      {notice === null ? null : (
        <p className={styles.notice} data-tone={notice.tone} data-toast="" role="status">
          {notice.text}
        </p>
      )}
      {open === 'rename' ? (
        <div className={styles.fieldRow}>
          {settings.storages.map((s) => (
            <StorageNameField
              key={`${s.id}:${s.displayName ?? ''}`}
              storage={s}
              placeholder={defaults.get(s.id) ?? kindLabels[s.kind]}
              disabled={disabled}
              onSaved={() => {
                setNotice({ tone: 'ok', text: STORAGE_RENAMED_TEXT });
                router.refresh();
              }}
              onFailed={() => {
                setNotice({ tone: 'danger', text: STORAGE_RENAME_FAILED_TEXT });
              }}
            />
          ))}
          <p className={styles.cardNote}>{STORAGE_RENAME_NOTE}</p>
        </div>
      ) : null}
      {open === 'add' ? (
        <>
          {disk.wsl ? (
            <p className={styles.notice} data-tone="warn">
              {DISK_WSL_NOTE}
            </p>
          ) : (
            <DiskWizard
              purposeLabels={kindLabels}
              active={disk.active}
              onAdded={() => {
                router.refresh();
              }}
              onClose={() => {
                setOpen(null);
              }}
            />
          )}
          <details className={styles.details}>
            <summary className={styles.summary}>{DISK_ADVANCED_SUMMARY}</summary>
            <div className={styles.detailsBody}>
              <p className={styles.cardNote}>{DISK_ADVANCED_LEAD}</p>
              <p className={styles.cardNote}>{STORAGE_ADD_LEAD}</p>
              {(['ring', 'archive'] as const).map((kind) => (
                <div key={kind}>
                  <h3 className={styles.fieldLabel}>{kindLabels[kind]}</h3>
                  <AddStorageForm
                    api="settings"
                    kind={kind}
                    root={kind === 'ring' ? roots.ring : roots.archive}
                    askName
                    disabled={disabled}
                    takenPaths={settings.storages.map((s) => s.path)}
                    onAdded={() => {
                      router.refresh();
                    }}
                    setNotice={setNotice}
                  />
                </div>
              ))}
            </div>
          </details>
          <p className={styles.cardNote}>{STORAGE_ADD_NOTE}</p>
        </>
      ) : null}
    </>
  );
}

/** 保存先1つの名前の入力を表示する。入力欄から出たときに保存する（変えていなければ何もしない） */
function StorageNameField({
  storage,
  placeholder,
  disabled,
  onSaved,
  onFailed,
}: {
  /** 名前を付ける保存先 */
  storage: SettingsStorage;
  /** 名前が空のときに出す薄い文字 */
  placeholder: string;
  /** trueなら操作できない */
  disabled: boolean;
  /** 保存できたときに呼ぶ */
  onSaved: () => void;
  /** 保存できなかったときに呼ぶ */
  onFailed: () => void;
}) {
  const [value, setValue] = useState(storage.displayName ?? '');
  const save = async () => {
    const next = value.trim() === '' ? null : value.trim();
    if ((next ?? '') === (storage.displayName?.trim() ?? '')) return;
    const result = await callApi('PUT', `/api/settings/machines/storages/${storage.id}`, {
      displayName: next,
    }).catch(() => null);
    if (result?.ok === true) onSaved();
    else onFailed();
  };
  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>
        {STORAGE_NAME_LABEL}（置き場所：{storage.path}）
      </span>
      <input
        className={styles.input}
        type="text"
        maxLength={40}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(event) => {
          setValue(event.target.value);
        }}
        onBlur={() => {
          void save();
        }}
      />
    </label>
  );
}
