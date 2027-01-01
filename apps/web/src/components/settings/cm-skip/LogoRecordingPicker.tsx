/**
 * ロゴを作るのに使う録画を選ぶラジオの一覧。
 *
 * @module
 */
'use client';

import { useState } from 'react';
import type { CmSkipRecording } from '../../../lib/cm-skip';
import {
  PREFERRED_RECORDING_MS,
  VISIBLE_RECORDINGS,
  recordingKey,
} from '../../../lib/cm-skip-flow';
import {
  NO_RECORDINGS_TEXT,
  RECORDINGS_ARIA,
  RECORDING_NOTE,
  SHORT_RECORDING_TAG,
  moreRecordingsLabel,
} from '../../../lib/cm-skip-messages';
import { formatDuration, formatStart } from '../../../lib/format';
import shared from '../Settings.module.css';
import styles from './CmSkip.module.css';

/** 一覧の項目の間の全角空白 */
const GAP = '\u3000';

/** ロゴを作るのに使う録画を選ぶ、ラジオの一覧を表示する。8件を超える分は畳む */
export function LogoRecordingPicker({
  recordings,
  selected,
  onSelect,
  disabled = false,
  note = RECORDING_NOTE,
  name = 'cm-logo-recording',
  ariaLabel = RECORDINGS_ARIA,
}: {
  /** 選べる録画の一覧 */
  recordings: readonly CmSkipRecording[];
  /** 選んでいる録画のキー（`recordingKey`の値）。なければ`null` */
  selected: string | null;
  /** 録画を選んだときに、その録画のキーで呼ばれる */
  onSelect: (key: string) => void;
  /** `true`のあいだは操作できない（既定は`false`） */
  disabled?: boolean;
  /** 録画の一覧の上の説明（ロゴのデータを読み込むときは、確認に使う録画の説明） */
  note?: string;
  /** ラジオの名前（同じ画面に一覧を2つ出すとき、確かめの1本の入れ替えで分ける） */
  name?: string;
  /** 一覧の読み上げ用のラベル */
  ariaLabel?: string;
}) {
  const [showAll, setShowAll] = useState(false);
  if (recordings.length === 0) return <p className={shared.notice}>{NO_RECORDINGS_TEXT}</p>;
  // 選んでいる録画が畳んだ側にあれば、開いておく
  const selectedIndex = recordings.findIndex((r) => recordingKey(r) === selected);
  const visible =
    showAll || selectedIndex >= VISIBLE_RECORDINGS
      ? recordings
      : recordings.slice(0, VISIBLE_RECORDINGS);
  const hidden = recordings.length - visible.length;
  return (
    <>
      <p className={styles.note}>{note}</p>
      <fieldset className={styles.recordings} aria-label={ariaLabel}>
        {visible.map((recording) => {
          const key = recordingKey(recording);
          return (
            <label key={key} className={styles.recording}>
              <input
                type="radio"
                name={name}
                value={key}
                checked={key === selected}
                disabled={disabled}
                onChange={() => {
                  onSelect(key);
                }}
              />
              <span className={styles.recordingBody}>
                <span className={styles.recordingName}>{recording.name}</span>
                <span className={styles.recordingMeta}>
                  {formatStart(new Date(recording.startAt))}
                  {GAP}
                  {formatDuration(recording.durationMs)}
                </span>
                {recording.durationMs < PREFERRED_RECORDING_MS ? (
                  <span className={shared.tag}>{SHORT_RECORDING_TAG}</span>
                ) : null}
              </span>
            </label>
          );
        })}
      </fieldset>
      {hidden > 0 ? (
        <button
          type="button"
          className={shared.subToggle}
          onClick={() => {
            setShowAll(true);
          }}
        >
          {moreRecordingsLabel(hidden)}
        </button>
      ) : null}
    </>
  );
}
