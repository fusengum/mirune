/**
 * 「個人設定」の再生の設定フォーム。
 *
 * ユーザーごとの設定をAPIへ保存する。カードごとに保存し、結果は押したカードの中に出す。
 *
 * @see docs/design/users.md
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { type Resolution, resolutions } from '@mirune/shared/domain';
import {
  AUTO_SKIP_CM_NOTE,
  AUTO_SKIP_CM_SAVED_TEXT,
  AUTO_SKIP_CM_TITLE,
  CAPTIONS_LABEL,
  CAPTIONS_NOTE,
  CAPTIONS_SAVED_TEXT,
  CAPTIONS_TITLE,
  COMPATIBILITY_NOTE,
  DATA_BROADCAST_AUTO_LABEL,
  DATA_BROADCAST_AUTO_NOTE,
  DATA_BROADCAST_AUTO_SAVED_TEXT,
  DATA_BROADCAST_AUTO_TITLE,
  AUTO_NEXT_NOTE,
  HIDE_ROUTINE_LABEL,
  HIDE_ROUTINE_NOTE,
  RECOMMEND_SETTINGS_TITLE,
  hideRoutineSavedText,
  COMPATIBILITY_SAVED_TEXT,
  RESOLUTION_SAVED_TEXT,
  SAVE_FAILED_TEXT,
  SERIES_PLAYTHROUGH_TITLE,
  SKIP_WATCHED_LABEL,
  SKIP_WATCHED_NOTE,
  seriesPlaythroughSavedText,
} from '../../lib/settings-messages';
import { AUTO_NEXT_LABEL, CM_AUTO_SKIP_LABEL } from '../../lib/watch-messages';
import { SeriesPlaythroughSwitch } from '../SeriesPlaythroughSwitch';
import styles from './Settings.module.css';

/** 再生の設定（再生の最初の解像度、互換性を優先するか、CMを自動でとばすかなど）を表示する */
export function MeForm({
  defaultResolution,
  preferCompatibility,
  autoSkipCm,
  captionsOn,
  autoOpenDataBroadcast,
  autoNextEpisode,
  skipWatchedEpisodes,
  hideRoutine,
}: {
  /** 再生の最初の解像度 */
  defaultResolution: Resolution;
  /** 互換性を優先するか（どの端末でも再生できる形式に変換して再生する） */
  preferCompatibility: boolean;
  /** CMを自動でとばすか */
  autoSkipCm: boolean;
  /** 字幕を初めから出すか */
  captionsOn: boolean;
  /** データ放送を自動で表示するか */
  autoOpenDataBroadcast: boolean;
  /** 最後まで再生したあと、同じシリーズの次の回を自動で開始するか */
  autoNextEpisode: boolean;
  /** 次の回を選択するとき、視聴済みの回をスキップするか */
  skipWatchedEpisodes: boolean;
  /** 定時のニュースなどの定番の番組を、おすすめとよく視聴するシリーズに表示しないか */
  hideRoutine: boolean;
}) {
  const router = useRouter();
  const [resolution, setResolution] = useState<Resolution>(defaultResolution);
  const [compatible, setCompatible] = useState(preferCompatibility);
  const [autoSkip, setAutoSkip] = useState(autoSkipCm);
  const [captions, setCaptions] = useState(captionsOn);
  const [dataAuto, setDataAuto] = useState(autoOpenDataBroadcast);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{
    card: string;
    tone: 'ok' | 'danger';
    text: string;
  } | null>(null);
  // 結果は、押した保存のあるカードの中に出す（下のカードに押し流されない）
  const resultOf = (card: string) =>
    outcome?.card !== card ? null : (
      <p
        className={styles.notice}
        data-tone={outcome.tone}
        data-toast=""
        role={outcome.tone === 'danger' ? 'alert' : 'status'}
      >
        {outcome.text}
      </p>
    );

  const request = async (card: string, run: () => Promise<Response>, okText: string) => {
    setBusy(true);
    setOutcome(null);
    try {
      const response = await run();
      if (!response.ok) {
        setOutcome({ card, tone: 'danger', text: SAVE_FAILED_TEXT });
        return;
      }
      setOutcome({ card, tone: 'ok', text: okText });
      router.refresh();
    } catch {
      setOutcome({ card, tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className={styles.card} aria-labelledby="resolution-heading">
        <h2 id="resolution-heading" className={styles.cardTitle}>
          既定の解像度
        </h2>
        <p className={styles.cardNote}>
          再生を開始するときの解像度です。元の映像より高い解像度を選択しているときは、元の解像度で再生します。再生中にプレーヤーで選択し直すこともできます。
        </p>
        <div className={styles.fieldRow}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>解像度</span>
            <select
              className={styles.select}
              value={resolution}
              disabled={busy}
              onChange={(event) => {
                setResolution(event.target.value as Resolution);
              }}
            >
              {resolutions.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={busy}
            onClick={() => {
              void request(
                'resolution',
                () =>
                  fetch('/api/me/resolution', {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ resolution }),
                  }),
                RESOLUTION_SAVED_TEXT,
              );
            }}
          >
            解像度を保存
          </button>
        </div>
        {resultOf('resolution')}
      </section>

      <section className={styles.card} aria-labelledby="compat-heading">
        <h2 id="compat-heading" className={styles.cardTitle}>
          再生の互換性
        </h2>
        <p className={styles.cardNote}>{COMPATIBILITY_NOTE}</p>
        <div className={styles.fieldRow}>
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={compatible}
              disabled={busy}
              onChange={(event) => {
                setCompatible(event.target.checked);
              }}
            />
            互換性を優先する
          </label>
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={busy}
            onClick={() => {
              void request(
                'compatibility',
                () =>
                  fetch('/api/me/compatibility', {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ preferCompatibility: compatible }),
                  }),
                COMPATIBILITY_SAVED_TEXT,
              );
            }}
          >
            互換性を保存
          </button>
        </div>
        {resultOf('compatibility')}
      </section>
      <section className={styles.card} aria-labelledby="cm-skip-heading">
        <h2 id="cm-skip-heading" className={styles.cardTitle}>
          {AUTO_SKIP_CM_TITLE}
        </h2>
        <p className={styles.cardNote}>{AUTO_SKIP_CM_NOTE}</p>
        <div className={styles.fieldRow}>
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={autoSkip}
              disabled={busy}
              onChange={(event) => {
                setAutoSkip(event.target.checked);
              }}
            />
            {CM_AUTO_SKIP_LABEL}
          </label>
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={busy}
            onClick={() => {
              void request(
                'auto-skip-cm',
                () =>
                  fetch('/api/me/auto-skip-cm', {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ autoSkipCm: autoSkip }),
                  }),
                AUTO_SKIP_CM_SAVED_TEXT,
              );
            }}
          >
            CMスキップを保存
          </button>
        </div>
        {resultOf('auto-skip-cm')}
      </section>
      <section className={styles.card} aria-labelledby="captions-heading">
        <h2 id="captions-heading" className={styles.cardTitle}>
          {CAPTIONS_TITLE}
        </h2>
        <p className={styles.cardNote}>{CAPTIONS_NOTE}</p>
        <div className={styles.fieldRow}>
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={captions}
              disabled={busy}
              onChange={(event) => {
                setCaptions(event.target.checked);
              }}
            />
            {CAPTIONS_LABEL}
          </label>
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={busy}
            onClick={() => {
              void request(
                'captions',
                () =>
                  fetch('/api/me/captions', {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ captionsOn: captions }),
                  }),
                CAPTIONS_SAVED_TEXT,
              );
            }}
          >
            字幕を保存
          </button>
        </div>
        {resultOf('captions')}
      </section>
      <section className={styles.card} aria-labelledby="data-broadcast-heading">
        <h2 id="data-broadcast-heading" className={styles.cardTitle}>
          {DATA_BROADCAST_AUTO_TITLE}
        </h2>
        <p className={styles.cardNote}>{DATA_BROADCAST_AUTO_NOTE}</p>
        <div className={styles.fieldRow}>
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={dataAuto}
              disabled={busy}
              onChange={(event) => {
                setDataAuto(event.target.checked);
              }}
            />
            {DATA_BROADCAST_AUTO_LABEL}
          </label>
          <button
            type="button"
            className={`${styles.button} ${styles.primary}`}
            disabled={busy}
            onClick={() => {
              void request(
                'data-broadcast',
                () =>
                  fetch('/api/me/data-broadcast', {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ autoOpen: dataAuto }),
                  }),
                DATA_BROADCAST_AUTO_SAVED_TEXT,
              );
            }}
          >
            データ放送を保存
          </button>
        </div>
        {resultOf('data-broadcast')}
      </section>
      <section className={styles.card} aria-labelledby="series-playthrough-heading">
        <h2 id="series-playthrough-heading" className={styles.cardTitle}>
          {SERIES_PLAYTHROUGH_TITLE}
        </h2>
        {(
          [
            ['autoNext', AUTO_NEXT_LABEL, AUTO_NEXT_NOTE, autoNextEpisode],
            ['skipWatched', SKIP_WATCHED_LABEL, SKIP_WATCHED_NOTE, skipWatchedEpisodes],
          ] as const
        ).map(([setting, label, note, checked]) => (
          <div key={setting} className={styles.switchItem}>
            <span className={styles.switchText}>
              <span id={`${setting}-label`} className={styles.switchLabel}>
                {label}
              </span>
              <span id={`${setting}-note`} className={styles.switchNote}>
                {note}
              </span>
            </span>
            <SeriesPlaythroughSwitch
              setting={setting}
              checked={checked}
              labelledBy={`${setting}-label`}
              describedBy={`${setting}-note`}
              onSaved={(value) => {
                setOutcome({
                  card: 'series-playthrough',
                  tone: 'ok',
                  text: seriesPlaythroughSavedText({ setting, value }),
                });
              }}
            />
          </div>
        ))}
        {resultOf('series-playthrough')}
      </section>
      <section className={styles.card} aria-labelledby="recommend-settings-heading">
        <h2 id="recommend-settings-heading" className={styles.cardTitle}>
          {RECOMMEND_SETTINGS_TITLE}
        </h2>
        <div className={styles.switchItem}>
          <span className={styles.switchText}>
            <span id="hide-routine-label" className={styles.switchLabel}>
              {HIDE_ROUTINE_LABEL}
            </span>
            <span id="hide-routine-note" className={styles.switchNote}>
              {HIDE_ROUTINE_NOTE}
            </span>
          </span>
          <SeriesPlaythroughSwitch
            setting="hideRoutine"
            endpoint="/api/me/recommend"
            checked={hideRoutine}
            labelledBy="hide-routine-label"
            describedBy="hide-routine-note"
            onSaved={(value) => {
              setOutcome({ card: 'recommend', tone: 'ok', text: hideRoutineSavedText(value) });
            }}
          />
        </div>
        {resultOf('recommend')}
      </section>
    </>
  );
}
