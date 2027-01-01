/**
 * バックアップ先1つのカード。名前、フォルダー、対象、中身、フォルダーの形、状態、空き容量、本数、最後にコピーした日時、
 * 定期の確認の結果と、操作（設定を変更、一時停止・再開、失敗した番組を再実行、削除）。
 *
 * @see docs/design/export.md §8.1
 * @module
 */
'use client';

import { useState } from 'react';
import {
  ACTION_FAILED_TEXT,
  ACTION_LABELS,
  ALL_SCOPE_NOTICE,
  CONTENT_LABELS,
  FALLBACK_SHORT,
  FIELD_LABELS,
  LAYOUT_CHANGE_NOTE,
  LAYOUT_LABELS,
  MISSING_HINT,
  NEVER_COPIED_TEXT,
  PAUSED_TEXT,
  REMOVED_TEXT,
  REMOVE_CONFIRM_TITLE,
  RESUMED_TEXT,
  SAVED_TEXT,
  SCOPE_LABELS,
  STATE_SHORT,
  STATE_TEXTS,
  checkText,
  countsText,
  lostText,
  missedText,
  removeConfirmText,
  retriedText,
  skippedText,
  spaceText,
  stateKey,
  suspectText,
} from '../../../lib/export-messages';
import type { ExportTargetView } from '../../../lib/export-settings';
import { formatStart } from '../../../lib/format';
import { callApi } from '../../setup/api';
import { ConfirmDialog } from '../ConfirmDialog';
import shared from '../Settings.module.css';
import type { ExportNotice } from './ExportAddForm';
import local from './Export.module.css';
import {
  type ExportTargetFieldValues,
  ExportTargetFields,
  nameProblem,
} from './ExportTargetFields';

/** バックアップ先1つのカードを表示する */
export function ExportTargetCard({
  target,
  storeMode,
  onChanged,
}: {
  /** バックアップ先 */
  target: ExportTargetView;
  /** 番組の残し方 */
  storeMode: 'convert' | 'dr';
  /** 操作のあと、一覧を読み直すのに呼ぶ（結果の文を渡す） */
  onChanged: (notice: ExportNotice) => void;
}) {
  const [editing, setEditing] = useState<ExportTargetFieldValues | null>(null);
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<ExportNotice>(null);
  const key = stateKey(target);
  const url = `/api/settings/export/targets/${target.id}`;

  const run = async (
    method: 'PATCH' | 'DELETE' | 'POST',
    path: string,
    body: unknown,
    done: (response: Record<string, unknown> | null) => string,
  ) => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await callApi(method, path, body).catch(() => null);
      if (result?.ok !== true) {
        setNotice({ tone: 'danger', text: ACTION_FAILED_TEXT });
        return false;
      }
      onChanged({ tone: 'ok', text: done(result.body) });
      return true;
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (editing === null) return;
    const ok = await run('PATCH', url, { ...editing, name: editing.name.trim() }, () => SAVED_TEXT);
    if (ok) setEditing(null);
  };

  const facts: [string, string][] = [
    [FIELD_LABELS.folder, target.dir],
    [FIELD_LABELS.scope, SCOPE_LABELS[target.scope]],
    [
      FIELD_LABELS.content,
      `${CONTENT_LABELS[target.content]}${
        target.content !== 'both' && target.fallback ? FALLBACK_SHORT : ''
      }`,
    ],
    [FIELD_LABELS.layout, LAYOUT_LABELS[target.layout]],
    [FIELD_LABELS.space, spaceText(target.freeBytes, target.totalBytes)],
    [
      FIELD_LABELS.counts,
      countsText({ done: target.done, waiting: target.waiting, failed: target.failed }),
    ],
    [
      FIELD_LABELS.lastCopied,
      target.lastExportedAt === null
        ? NEVER_COPIED_TEXT
        : formatStart(new Date(target.lastExportedAt)),
    ],
    [
      FIELD_LABELS.check,
      checkText(
        target.checkedAt === null ? null : formatStart(new Date(target.checkedAt)),
        target.recopiedRecent,
      ),
    ],
  ];

  return (
    <section className={shared.card} aria-labelledby={`export-target-${target.id}`}>
      <div className={local.cardHead}>
        <h3 id={`export-target-${target.id}`} className={shared.cardTitle}>
          {target.name}
        </h3>
        <span className={local.state} data-state={key}>
          {STATE_SHORT[key]}
        </span>
      </div>

      {key === 'missing' || key === 'full' ? (
        <div className={shared.notice} data-tone="danger" role="status">
          <p>{STATE_TEXTS[key]}</p>
          {key === 'missing' ? <p>{MISSING_HINT}</p> : null}
        </div>
      ) : null}
      {target.suspectCount === null ? null : (
        <p className={shared.notice} data-tone="danger">
          {suspectText(target.suspectCount)}
        </p>
      )}
      {target.scope === 'all' ? (
        <p className={shared.notice} data-tone="warn">
          {ALL_SCOPE_NOTICE}
        </p>
      ) : null}
      {target.missedRecent > 0 ? (
        <p className={shared.danger}>{missedText(target.missedRecent)}</p>
      ) : null}

      {editing === null ? (
        <dl className={shared.facts}>
          {facts.map(([label, value]) => (
            <div key={label} className={shared.fact}>
              <dt>{label}</dt>
              <dd className={label === FIELD_LABELS.folder ? local.path : undefined}>{value}</dd>
            </div>
          ))}
          {target.skipped > 0 ? (
            <div className={shared.fact}>
              <dt>{FIELD_LABELS.state}</dt>
              <dd>{skippedText(target.skipped)}</dd>
            </div>
          ) : null}
          {target.lost > 0 ? (
            <div className={shared.fact}>
              <dt>{FIELD_LABELS.state}</dt>
              <dd className={shared.warn}>{lostText(target.lost)}</dd>
            </div>
          ) : null}
        </dl>
      ) : (
        <>
          <ExportTargetFields
            values={editing}
            storeMode={storeMode}
            disabled={busy}
            onChange={setEditing}
          />
          {editing.layout === target.layout ? null : (
            <p className={shared.cardNote}>{LAYOUT_CHANGE_NOTE}</p>
          )}
        </>
      )}

      {notice === null ? null : (
        <p className={shared.notice} data-tone={notice.tone} role="alert">
          {notice.text}
        </p>
      )}

      <div className={shared.actions}>
        {editing === null ? (
          <>
            <button
              type="button"
              className={shared.button}
              disabled={busy}
              onClick={() => {
                setNotice(null);
                setEditing({
                  name: target.name,
                  scope: target.scope,
                  content: target.content,
                  fallback: target.fallback,
                  layout: target.layout,
                });
              }}
            >
              {ACTION_LABELS.edit}
            </button>
            <button
              type="button"
              className={shared.button}
              disabled={busy}
              onClick={() => {
                void run('PATCH', url, { enabled: !target.enabled }, () =>
                  target.enabled ? PAUSED_TEXT : RESUMED_TEXT,
                );
              }}
            >
              {target.enabled ? ACTION_LABELS.pause : ACTION_LABELS.resume}
            </button>
            {target.failed > 0 ? (
              <button
                type="button"
                className={shared.button}
                disabled={busy}
                onClick={() => {
                  void run('POST', `${url}/retry`, undefined, (body) =>
                    retriedText(typeof body?.count === 'number' ? body.count : 0),
                  );
                }}
              >
                {ACTION_LABELS.retry}
              </button>
            ) : null}
            <button
              type="button"
              className={`${shared.button} ${shared.dangerButton}`}
              disabled={busy}
              onClick={() => {
                setRemoving(true);
              }}
            >
              {ACTION_LABELS.remove}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className={`${shared.button} ${shared.primary}`}
              disabled={busy || nameProblem(editing.name) !== null}
              aria-busy={busy}
              onClick={() => {
                void save();
              }}
            >
              {ACTION_LABELS.save}
            </button>
            <button
              type="button"
              className={shared.button}
              disabled={busy}
              onClick={() => {
                setEditing(null);
              }}
            >
              {ACTION_LABELS.cancel}
            </button>
          </>
        )}
      </div>

      <ConfirmDialog
        open={removing}
        title={REMOVE_CONFIRM_TITLE}
        lines={[removeConfirmText(target.name)]}
        confirmLabel={ACTION_LABELS.remove}
        cancelLabel={ACTION_LABELS.cancel}
        danger
        busy={busy}
        onConfirm={() => {
          void run('DELETE', url, undefined, () => REMOVED_TEXT).then(() => {
            setRemoving(false);
          });
        }}
        onCancel={() => {
          setRemoving(false);
        }}
      />
    </section>
  );
}
