/**
 * 全録の状態の、問題のない局のタイル。
 *
 * @module
 */

'use client';

import { useId, useState } from 'react';
import styles from './StatusTiles.module.css';

/** 問題のない局のタイル1つ */
export interface StatusTile {
  /** 局のid */
  id: number;
  /** 局名 */
  name: string;
  /** 局の番号（なければnull） */
  number: string | null;
  /** タイルに添える録画の状態（「録画中」） */
  state: string;
  /** 状態の色（okは通常、mutedは控えめ） */
  tone: 'ok' | 'muted';
  /** 押すと出す詳細（項目名と値） */
  details: readonly { label: string; value: string }[];
}

/**
 * 問題のない局のタイルを表示する。押すと下に詳細を出し、もう一度押すと閉じる（番組表の「選んだ番組のバー」と同じ動き）。
 * 詳細の欄は、読み上げで内容が伝わるよう、変わったときに知らせる。タイルの状態は文字でも出し、色だけにしない
 */
export function StatusTiles({
  tiles,
  label,
}: {
  /** 表示するタイル */
  tiles: readonly StatusTile[];
  /** タイルの並びの名前（読み上げに使う） */
  label: string;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const panelId = useId();
  const current = tiles.find((t) => t.id === selected) ?? null;
  return (
    <>
      <div className={styles.tiles} role="group" aria-label={label}>
        {tiles.map((t) => (
          <button
            key={t.id}
            type="button"
            className={styles.tile}
            aria-pressed={t.id === selected}
            aria-controls={panelId}
            onClick={() => {
              setSelected((prev) => (prev === t.id ? null : t.id));
            }}
          >
            <span className={styles.name}>
              {t.name}
              {t.number === null ? null : <span className={styles.number}>{t.number}</span>}
            </span>
            <span className={styles.state} data-tone={t.tone}>
              {t.state}
            </span>
          </button>
        ))}
      </div>
      <div id={panelId} aria-live="polite">
        {current === null ? null : (
          <dl className={styles.detail}>
            <div className={styles.detailName}>
              <dt className={styles.srOnly}>局</dt>
              <dd>
                {current.name}
                {current.number === null ? null : (
                  <span className={styles.number}>{current.number}</span>
                )}
              </dd>
            </div>
            {current.details.map((d) => (
              <div key={d.label} className={styles.detailItem}>
                <dt>{d.label}</dt>
                <dd>{d.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </>
  );
}
