/**
 * 字幕の字体のカード。この人の選択（ユーザーごと）と、このMiruneに入れる字体（共通）を扱う。設定の「字幕」で使用する。
 *
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState } from 'react';
import {
  BUNDLED_CAPTION_FONT_LABEL,
  CAPTION_FONT_FILES_MAX,
  CAPTION_FONT_INFO,
  type CaptionFontChoice,
  type CaptionFontKind,
  captionFontChoices,
  captionFontKinds,
} from '@mirune/shared/domain';
import {
  CAPTION_FONT_NOTE,
  CAPTION_FONT_NOT_INSTALLED_SUFFIX,
  CAPTION_FONT_SAVED_TEXT,
  CAPTION_FONT_TOO_MANY,
  CAPTION_FONT_TITLE,
  captionFontInstallFailedText,
  captionFontInstalledText,
  captionFontRemovedText,
  SAVE_FAILED_TEXT,
} from '../../lib/settings-messages';
import { ConfirmDialog } from './ConfirmDialog';
import styles from './Settings.module.css';

/**
 * 字体の選択を画面に出す名前にする
 *
 * @param choice 字体の選択
 * @returns 画面に出す名前
 */
const labelOf = (choice: CaptionFontChoice): string =>
  choice === 'bundled' ? BUNDLED_CAPTION_FONT_LABEL : CAPTION_FONT_INFO[choice].label;

/** 字幕の字体のカード。この人の選択（ユーザーごと）と、このMiruneに入れる字体（共通）を扱う */
export function CaptionFontCard({
  installed,
  selected,
}: {
  /** このMiruneに入れてある字体 */
  installed: CaptionFontKind[];
  /** この人が選択している字体 */
  selected: CaptionFontChoice;
}) {
  const router = useRouter();
  const fileInput = useRef<HTMLInputElement>(null);
  const [choice, setChoice] = useState<CaptionFontChoice>(selected);
  const [removing, setRemoving] = useState<CaptionFontKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);

  const run = async (action: () => Promise<{ ok: boolean; text: string }>) => {
    setBusy(true);
    setResult(null);
    try {
      const outcome = await action();
      setResult({ tone: outcome.ok ? 'ok' : 'danger', text: outcome.text });
      if (outcome.ok) router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      const response = await fetch('/api/me/caption-font', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ captionFont: choice }),
      });
      return { ok: response.ok, text: response.ok ? CAPTION_FONT_SAVED_TEXT : SAVE_FAILED_TEXT };
    });

  const install = () => {
    const files = [...(fileInput.current?.files ?? [])];
    if (files.length === 0) return Promise.resolve();
    if (files.length > CAPTION_FONT_FILES_MAX) {
      setResult({ tone: 'danger', text: CAPTION_FONT_TOO_MANY });
      return Promise.resolve();
    }
    return run(async () => {
      const form = new FormData();
      for (const file of files) form.append('file', file);
      const response = await fetch('/api/settings/caption-fonts', { method: 'POST', body: form });
      const body = (await response.json().catch(() => null)) as {
        installed?: CaptionFontKind[];
        reason?: string;
      } | null;
      if (!response.ok) {
        return { ok: false, text: captionFontInstallFailedText(body?.reason) };
      }
      if (fileInput.current) fileInput.current.value = '';
      return { ok: true, text: captionFontInstalledText(body?.installed ?? []) };
    });
  };

  const remove = (kind: CaptionFontKind) =>
    run(async () => {
      const response = await fetch(`/api/settings/caption-fonts/${kind}`, { method: 'DELETE' });
      setRemoving(null);
      return {
        ok: response.ok,
        text: response.ok ? captionFontRemovedText(kind) : SAVE_FAILED_TEXT,
      };
    });

  return (
    <section className={styles.card} aria-labelledby="caption-font-heading">
      <h2 id="caption-font-heading" className={styles.cardTitle}>
        {CAPTION_FONT_TITLE}
      </h2>
      <p className={styles.cardNote}>{CAPTION_FONT_NOTE}</p>
      <div className={styles.fieldRow}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>フォント</span>
          <select
            className={styles.select}
            value={choice}
            disabled={busy}
            onChange={(event) => {
              setChoice(event.target.value as CaptionFontChoice);
            }}
          >
            {captionFontChoices.map((c) => {
              const missing = c !== 'bundled' && !installed.includes(c);
              return (
                <option key={c} value={c} disabled={missing}>
                  {labelOf(c)}
                  {missing ? CAPTION_FONT_NOT_INSTALLED_SUFFIX : ''}
                </option>
              );
            })}
          </select>
        </label>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={busy}
          onClick={() => {
            void save();
          }}
        >
          フォントを保存
        </button>
      </div>

      <div className={styles.fieldRow}>
        <label className={styles.field}>
          <span className={styles.fieldLabel}>フォントのファイル</span>
          <input
            ref={fileInput}
            className={styles.input}
            type="file"
            accept=".ttc,.ttf,.otf"
            multiple
            disabled={busy}
          />
        </label>
        <button
          type="button"
          className={styles.button}
          disabled={busy}
          onClick={() => {
            void install();
          }}
        >
          フォントを追加する
        </button>
      </div>

      {installed.length === 0 ? null : (
        <ul className={styles.list} aria-label="追加したフォント">
          {captionFontKinds
            .filter((k) => installed.includes(k))
            .map((kind) => (
              <li key={kind} className={styles.listItem}>
                <span className={styles.listBody}>{CAPTION_FONT_INFO[kind].label}</span>
                <button
                  type="button"
                  className={`${styles.button} ${styles.dangerButton}`}
                  disabled={busy}
                  onClick={() => {
                    setRemoving(kind);
                  }}
                >
                  削除
                </button>
              </li>
            ))}
        </ul>
      )}
      {result === null ? null : (
        <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
          {result.text}
        </p>
      )}
      <ConfirmDialog
        open={removing !== null}
        title="フォントの削除"
        lines={[
          `${removing === null ? '' : CAPTION_FONT_INFO[removing].label}を削除します。このフォントを選択している人の字幕は、同梱のフォントで表示されます。`,
          'もう一度使用するときは、ファイルを再度追加してください。',
        ]}
        confirmLabel="削除"
        cancelLabel="やめる"
        danger
        busy={busy}
        onConfirm={() => {
          if (removing !== null) void remove(removing);
        }}
        onCancel={() => {
          setRemoving(null);
        }}
      />
    </section>
  );
}
