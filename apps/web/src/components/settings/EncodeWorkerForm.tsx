/**
 * ワーカー1台ぶんの変換の設定フォーム。設定の「変換」と、初期設定の変換の手順で使用する。
 *
 * @see docs/design/cm-detection.md §1
 * @see docs/design/encoders.md
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  CM_DETECT_CONCURRENCY_MAX,
  type EncodeBackend,
  encodeBackendValues,
  isReadyBackend,
  isReadyStreamBackend,
  isUnavailableBackend,
} from '@mirune/shared/domain';
import { formatStart } from '../../lib/format';
import {
  CM_DETECT_CONCURRENCY_LABEL,
  CM_DETECT_CONCURRENCY_NOTE,
  ENCODE_VIEWING_NOTE,
  ENCODE_WINDOW_NOTE,
  ENCODER_LABELS,
  ENCODER_NOT_READY,
  ENCODER_NOT_READY_TEXT,
  ENCODER_UNAVAILABLE,
  ENCODER_UNAVAILABLE_TEXT,
  ENCODE_SOFTWARE_FALLBACK_LABEL,
  ENCODE_SOFTWARE_FALLBACK_NOTE,
  ENCODE_SOFTWARE_NOTE,
  ENCODE_STREAM_BACKEND_LABEL,
  ENCODE_STREAM_BACKEND_NOTE,
  SAVE_FAILED_TEXT,
  encodeWindowText,
} from '../../lib/settings-messages';
import { WORKER_NAME_LABEL, WORKER_NAME_NOTE } from '../../lib/setup-messages';
import type { SettingsWorker } from '../../lib/settings-encoding';
import { workerLabel } from '../../lib/host-label';
import styles from './Settings.module.css';

const HOURS = Array.from({ length: 24 }, (_, h) => h);

/**
 * ワーカー1台ぶんの変換の設定。エンコーダー（NVIDIA・Intel・AMDのGPU、ソフトウェア）、同時に動かす数、変換する時間帯を編集する。
 * 設定の画面では、CMのツールのあるマシンに、CMの位置を同時に調べる数も出す（`showCmDetect`。ウィザードでは聞かない）。
 */
export function EncodeWorkerForm({
  worker,
  index = 0,
  alive,
  showCmDetect = false,
  convertUnused = false,
}: {
  /** 編集するワーカー */
  worker: SettingsWorker;
  /** 一覧の中の番号（名前のない追加の変換マシンを「変換マシン1」と呼ぶため） */
  index?: number;
  /** 心拍が新しい（動作中）。サーバーで判定して渡す */
  alive: boolean;
  /** CMの位置を同時に調べる数の欄を出す */
  showCmDetect?: boolean;
  /**
   * 番組の変換を行わない（DR（放送画質）のまま残す間）。変換の項目（エンコーダー、ソフトウェアへの切り替え、同時に変換する数、
   * 変換を行う時間帯）の入力を止める。値は残す（docs/design/dr-store.md §16.4）
   */
  convertUnused?: boolean;
}) {
  const router = useRouter();
  const [displayName, setDisplayName] = useState(worker.displayName ?? '');
  const [backend, setBackend] = useState<EncodeBackend>(worker.encodeBackend);
  const [softwareFallback, setSoftwareFallback] = useState(worker.softwareFallback);
  const [streamBackend, setStreamBackend] = useState<EncodeBackend>(worker.streamBackend);
  const [concurrency, setConcurrency] = useState(worker.concurrency);
  const cmDetectShown = showCmDetect && worker.cmCapable;
  const [cmDetectConcurrency, setCmDetectConcurrency] = useState(worker.cmDetectConcurrency);
  const [windowed, setWindowed] = useState(
    worker.windowStart !== null && worker.windowEnd !== null,
  );
  const [start, setStart] = useState(worker.windowStart ?? 1);
  const [end, setEnd] = useState(worker.windowEnd ?? 7);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger' | 'warn'; text: string } | null>(
    null,
  );

  const save = async () => {
    setBusy(true);
    setResult(null);
    try {
      const response = await fetch(`/api/settings/encoding/workers/${worker.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          displayName: displayName.trim() === '' ? null : displayName.trim(),
          encodeBackend: backend,
          softwareFallback,
          streamBackend,
          concurrency,
          ...(cmDetectShown ? { cmDetectConcurrency } : {}),
          windowStart: windowed ? start : null,
          windowEnd: windowed ? end : null,
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        error?: string;
        published?: boolean;
      } | null;
      if (!response.ok) {
        setResult({
          tone: 'danger',
          text:
            body?.error === 'not_ready'
              ? ENCODER_NOT_READY_TEXT
              : body?.error === 'unavailable'
                ? ENCODER_UNAVAILABLE_TEXT
                : SAVE_FAILED_TEXT,
        });
        return;
      }
      setResult({
        tone: body?.published === false ? 'warn' : 'ok',
        text:
          body?.published === false
            ? '保存しました。変換マシンへの反映は、マシンの次回の起動時になります。'
            : '保存しました。変換マシンには1分以内に反映されます。',
      });
      router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.card} aria-label={`変換マシン${workerLabel(worker, index)}`}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <h2 className={styles.cardTitle}>{workerLabel(worker, index)}</h2>
        <span className={styles.tag}>
          {worker.flavor === 'nvidia'
            ? 'NVIDIAのGPU'
            : worker.flavor === 'intel'
              ? 'Intel'
              : worker.flavor === 'amd'
                ? 'AMD'
                : 'GPUなし'}
        </span>
        <span className={alive ? styles.ok : styles.muted}>
          {alive
            ? '動作中'
            : worker.lastHeartbeatAt === null
              ? '未起動'
              : `停止中（前回の確認${formatStart(worker.lastHeartbeatAt)}）`}
        </span>
      </div>
      <label className={styles.field}>
        <span className={styles.fieldLabel}>{WORKER_NAME_LABEL}</span>
        <input
          className={styles.input}
          type="text"
          maxLength={40}
          value={displayName}
          disabled={busy}
          placeholder={workerLabel({ displayName: null, roles: worker.roles }, index)}
          onChange={(event) => {
            setDisplayName(event.target.value);
          }}
        />
        <span className={styles.cardNote}>{WORKER_NAME_NOTE}</span>
      </label>

      {/* 項目は縦に並べ、説明はその項目のすぐ下に置く（どの項目の説明かが分かるように） */}
      <label className={`${styles.field} ${styles.fieldNarrow}`}>
        <span className={styles.fieldLabel}>番組の変換に使用するエンコーダー</span>
        <select
          className={styles.select}
          value={backend}
          disabled={busy || convertUnused}
          onChange={(event) => {
            setBackend(event.target.value as EncodeBackend);
          }}
        >
          {encodeBackendValues.map((value) => (
            <option
              key={value}
              value={value}
              disabled={
                !isReadyBackend(value) || isUnavailableBackend(worker.availableEncoders, value)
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
        {backend === 'software' ? (
          <span className={styles.cardNote}>{ENCODE_SOFTWARE_NOTE}</span>
        ) : null}
      </label>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={softwareFallback}
          disabled={busy || convertUnused}
          onChange={(event) => {
            setSoftwareFallback(event.target.checked);
          }}
        />
        {ENCODE_SOFTWARE_FALLBACK_LABEL}
      </label>
      <p className={styles.cardNote}>{ENCODE_SOFTWARE_FALLBACK_NOTE}</p>
      <label className={`${styles.field} ${styles.fieldNarrow}`}>
        <span className={styles.fieldLabel}>{ENCODE_STREAM_BACKEND_LABEL}</span>
        <select
          className={styles.select}
          value={streamBackend}
          disabled={busy}
          onChange={(event) => {
            setStreamBackend(event.target.value as EncodeBackend);
          }}
        >
          {encodeBackendValues.map((value) => (
            <option key={value} value={value} disabled={!isReadyStreamBackend(value)}>
              {ENCODER_LABELS[value]}
              {isReadyStreamBackend(value) ? '' : `（${ENCODER_NOT_READY}）`}
            </option>
          ))}
        </select>
        <span className={styles.cardNote}>{ENCODE_STREAM_BACKEND_NOTE}</span>
      </label>
      <label className={`${styles.field} ${styles.fieldNarrow}`}>
        <span className={styles.fieldLabel}>同時に変換する数</span>
        <select
          className={styles.select}
          value={concurrency}
          disabled={busy || convertUnused}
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
        <span className={styles.cardNote}>{ENCODE_VIEWING_NOTE}</span>
      </label>
      {cmDetectShown ? (
        <label className={`${styles.field} ${styles.fieldNarrow}`}>
          <span className={styles.fieldLabel}>{CM_DETECT_CONCURRENCY_LABEL}</span>
          <select
            className={styles.select}
            value={cmDetectConcurrency}
            disabled={busy}
            onChange={(event) => {
              setCmDetectConcurrency(Number(event.target.value));
            }}
          >
            {Array.from({ length: CM_DETECT_CONCURRENCY_MAX }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <span className={styles.cardNote}>{CM_DETECT_CONCURRENCY_NOTE}</span>
        </label>
      ) : null}
      <div className={styles.fieldRow}>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={windowed}
            disabled={busy || convertUnused}
            onChange={(event) => {
              setWindowed(event.target.checked);
            }}
          />
          変換を行う時間帯を指定する
        </label>
        {windowed ? (
          <>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>開始</span>
              <select
                className={styles.select}
                value={start}
                disabled={busy || convertUnused}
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
            <label className={styles.field}>
              <span className={styles.fieldLabel}>終了</span>
              <select
                className={styles.select}
                value={end}
                disabled={busy || convertUnused}
                onChange={(event) => {
                  setEnd(Number(event.target.value));
                }}
              >
                {[...HOURS.slice(1), 24].map((h) => (
                  <option key={h} value={h}>
                    {h}:00
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : null}
      </div>
      {windowed ? <p className={styles.cardNote}>{encodeWindowText(start, end)}</p> : null}
      <p className={styles.cardNote}>{ENCODE_WINDOW_NOTE}</p>
      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.button} ${styles.primary}`}
          disabled={busy}
          aria-busy={busy}
          onClick={() => {
            void save();
          }}
        >
          保存
        </button>
      </div>
      {result === null ? null : (
        <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
          {result.text}
        </p>
      )}
    </section>
  );
}
