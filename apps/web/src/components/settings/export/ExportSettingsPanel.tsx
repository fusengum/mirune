/**
 * 「録画のバックアップ」のページの中身。バックアップ先のカードの並びと、追加の枠。
 *
 * 操作のあとは画面を読み直し（`router.refresh()`）、サーバーで読んだ一覧に差し替える。
 *
 * @see docs/design/export.md §8.1
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ACTION_LABELS, EXPORT_NONE_TEXT } from '../../../lib/export-messages';
import type { ExportSettingsView } from '../../../lib/export-settings';
import shared from '../Settings.module.css';
import { ExportAddForm, type ExportNotice } from './ExportAddForm';
import { ExportTargetCard } from './ExportTargetCard';

/** 「録画のバックアップ」のページの中身を表示する */
export function ExportSettingsPanel({
  settings,
  rootPath,
}: {
  /** サーバーで読んだバックアップ先の一覧と、番組の残し方 */
  settings: ExportSettingsView;
  /** 置き場所の、録画サーバーの上でのパス。分からなければnull */
  rootPath: string | null;
}) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<ExportNotice>(null);
  const changed = (next: ExportNotice) => {
    setNotice(next);
    router.refresh();
  };
  return (
    <>
      {notice === null ? null : (
        <p className={shared.notice} data-tone={notice.tone} data-toast="" role="status">
          {notice.text}
        </p>
      )}
      {settings.targets.length === 0 && !adding ? (
        <section className={shared.card}>
          <p className={shared.muted}>{EXPORT_NONE_TEXT}</p>
        </section>
      ) : null}
      {settings.targets.map((target) => (
        <ExportTargetCard
          key={target.id}
          target={target}
          storeMode={settings.storeMode}
          onChanged={changed}
        />
      ))}
      {adding ? (
        <ExportAddForm
          storeMode={settings.storeMode}
          rootPath={rootPath}
          onAdded={(next) => {
            setAdding(false);
            changed(next);
          }}
          onClose={() => {
            setAdding(false);
          }}
        />
      ) : (
        <div className={shared.actions}>
          <button
            type="button"
            className={`${shared.button} ${shared.primary}`}
            onClick={() => {
              setNotice(null);
              setAdding(true);
            }}
          >
            {ACTION_LABELS.add}
          </button>
        </div>
      )}
    </>
  );
}
