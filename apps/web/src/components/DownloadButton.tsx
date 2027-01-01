/**
 * 番組の「ダウンロード」ボタン。番組の詳細と再生画面で使う。
 *
 * `HEAD`・`GET /api/downloads/{mediaId}`を呼ぶ。
 *
 * @see docs/design/split-recordings.md §6.5
 * @module
 */

'use client';

import { useId, useState } from 'react';
import type { DownloadGroup, DownloadOptions } from '../lib/download-options';
import {
  DOWNLOAD_BROADCAST_NOTE,
  DOWNLOAD_INTRO,
  DOWNLOAD_LABEL,
  DOWNLOAD_NO_RESUME_NOTE,
  DOWNLOAD_RECORDING_NOTE,
  DOWNLOAD_RESUME_NOTE,
  type DownloadChoice,
  downloadChoiceLabels,
  downloadMessageFor,
  downloadStartedNote,
} from '../lib/download-messages';
import styles from './DownloadButton.module.css';

/**
 * 「ダウンロード」。番組をTSファイルとして持ち出す。押すと、変換済みとDR（放送画質）の選択肢を開く。
 * 選んだら、先にHEADで確かめる（録画中、同時数の上限、上書き済みなどの失敗を、ファイルの転送を始める前に言葉で伝える）。
 * 通れば、ブラウザのダウンロードとして本体を受ける。進み具合と再開はブラウザのダウンロードの一覧に任せる。
 */
export function DownloadButton({
  options,
  parts,
  compact = false,
}: {
  /** 選べるダウンロード（変換済み・DR） */
  options: DownloadOptions;
  /** 録画が分かれた番組：録画ごとの見出しで選択肢を分ける（2つ以上のとき）。なければoptionsだけ */
  parts?: readonly DownloadGroup[];
  /** 一覧の行に収まる小さいボタンにする */
  compact?: boolean;
}) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  /** 押した実体の番号（録画ごとに別のファイルなので、番号で区別する） */
  const [busy, setBusy] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<{ text: string; choice: DownloadChoice } | null>(null);

  const groups: readonly { key: string; heading: string | null; options: DownloadOptions }[] =
    parts !== undefined && parts.length >= 2 ? parts : [{ key: 'only', heading: null, options }];

  const start = async (choice: DownloadChoice, mediaId: number) => {
    const url = `/api/downloads/${mediaId}`;
    setBusy(mediaId);
    setError(null);
    setStarted(null);
    try {
      const head = await fetch(url, { method: 'HEAD', cache: 'no-store' });
      if (!head.ok) {
        setError(downloadMessageFor(head.headers.get('x-mirune-error'), head.status));
        return;
      }
      const length = Number(
        head.headers.get('x-mirune-size') ?? head.headers.get('content-length'),
      );
      // 本体はブラウザのダウンロードとして受ける（ファイル名は応答のContent-Disposition）
      const link = document.createElement('a');
      link.href = url;
      link.download = '';
      link.rel = 'noopener';
      document.body.append(link);
      link.click();
      link.remove();
      setStarted({
        text: downloadStartedNote(Number.isFinite(length) && length > 0 ? length : null),
        choice,
      });
    } catch {
      setError(downloadMessageFor(undefined));
    } finally {
      setBusy(null);
    }
  };

  const hasBroadcast = groups.some((group) => group.options.broadcast !== null);
  const recording = groups.some((group) => group.options.broadcast?.recording === true);

  return (
    <span className={styles.wrap}>
      <button
        type="button"
        className={`${styles.button} ${compact ? styles.compact : ''}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 4v11" />
          <path d="M7 11l5 5 5-5" />
          <path d="M5 20h14" />
        </svg>
        {DOWNLOAD_LABEL}
      </button>
      <span id={panelId} className={styles.panel} hidden={!open}>
        <span className={styles.intro}>{DOWNLOAD_INTRO}</span>
        {groups.map((group) => {
          const { converted, broadcast } = group.options;
          return (
            <span key={group.key} className={styles.group}>
              {group.heading === null ? null : (
                <span className={styles.groupHeading}>{group.heading}</span>
              )}
              <span
                className={styles.choices}
                role="group"
                aria-label={
                  group.heading === null
                    ? 'ダウンロードする映像'
                    : `ダウンロードする映像（${group.heading}）`
                }
              >
                {converted === null ? null : (
                  <button
                    type="button"
                    className={styles.choice}
                    disabled={busy !== null}
                    aria-busy={busy === converted}
                    onClick={() => {
                      void start('converted', converted);
                    }}
                  >
                    {downloadChoiceLabels.converted}
                  </button>
                )}
                {broadcast === null ? null : (
                  <button
                    type="button"
                    className={styles.choice}
                    disabled={busy !== null || broadcast.recording}
                    aria-busy={busy === broadcast.mediaId}
                    onClick={() => {
                      void start('broadcast', broadcast.mediaId);
                    }}
                  >
                    {downloadChoiceLabels.broadcast}
                  </button>
                )}
              </span>
            </span>
          );
        })}
        {hasBroadcast ? (
          <span className={styles.note}>
            {recording ? DOWNLOAD_RECORDING_NOTE : DOWNLOAD_BROADCAST_NOTE}
          </span>
        ) : null}
        {error === null ? null : (
          <span role="alert" className={styles.error}>
            {error}
          </span>
        )}
        {started === null ? null : (
          <span role="status" className={styles.note}>
            {started.text}
            {started.choice === 'broadcast' ? (
              <>
                <br />
                {DOWNLOAD_RESUME_NOTE}
                {DOWNLOAD_NO_RESUME_NOTE}
              </>
            ) : null}
          </span>
        )}
      </span>
    </span>
  );
}
