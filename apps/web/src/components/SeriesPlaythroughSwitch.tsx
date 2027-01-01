/**
 * 設定のスイッチ（押すとすぐ`PUT`して保存する）。
 * 既定は`PUT /api/me/series-playthrough`（シリーズの連続再生）。再生画面の「同じシリーズ」のカードと個人設定で使用する。
 *
 * @module
 */
'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { SAVE_FAILED_TEXT } from '../lib/settings-messages';
import styles from './SeriesPlaythroughSwitch.module.css';

/**
 * 切り替え（スイッチ）。押すとすぐ`endpoint`へPUTして保存する（既定はシリーズの連続再生の設定`/api/me/series-playthrough`）。
 * 再生画面の「同じシリーズ」のカードと、個人設定のカードが使う。名前は`labelledBy`の要素が付ける
 */
export function SeriesPlaythroughSwitch({
  setting,
  checked,
  labelledBy,
  describedBy,
  onSaved,
  endpoint = '/api/me/series-playthrough',
}: {
  /** 送る本文の項目名 */
  setting: string;
  /** 保存先のAPI */
  endpoint?: string;
  /** 初期の状態（オンか） */
  checked: boolean;
  /** 名前を付ける要素のid */
  labelledBy: string;
  /** 説明の要素のid */
  describedBy?: string;
  /** 保存できたあとに呼ぶ（設定の画面が「保存しました」を出す） */
  onSaved?: (value: boolean) => void;
}) {
  const router = useRouter();
  const [value, setValue] = useState(checked);
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState(false);

  const toggle = async () => {
    const next = !value;
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(endpoint, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ [setting]: next }),
      });
      if (!response.ok) {
        setError(true);
        return;
      }
      setValue(next);
      onSaved?.(next);
      startRefresh(() => {
        router.refresh();
      });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className={styles.wrap}>
      <button
        type="button"
        role="switch"
        aria-checked={value}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        className={styles.switch}
        disabled={busy || refreshing}
        onClick={() => {
          void toggle();
        }}
      />
      {error ? (
        <span role="alert" className={styles.error}>
          {SAVE_FAILED_TEXT}
        </span>
      ) : null}
    </span>
  );
}
