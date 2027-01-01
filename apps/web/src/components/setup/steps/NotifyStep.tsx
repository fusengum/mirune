/**
 * 初期設定ウィザード（`/setup`）の手順6「通知」。DiscordのWebhookのURLを設定する（あとで設定してもよい）。
 *
 * @see docs/design/setup-wizard.md §1
 * @module
 */
'use client';

import { useEffect, useState } from 'react';
import { stepBlockers } from '@mirune/shared/domain';
import {
  NOTIFY_CHOICES,
  NOTIFY_CONFIGURED_NOTE,
  NOTIFY_DECIDED_OFF,
  NOTIFY_DECIDED_ON,
  NOTIFY_LEAD,
  NOTIFY_TESTED_TEXT,
  NOTIFY_TEST_BUTTON,
  NOTIFY_TEST_FAILED_TEXT,
  NOTIFY_TITLE,
  NOTIFY_URL_NOTE,
  SKIP_NOTIFY_LABEL,
  WEBHOOK_LABEL,
  WEBHOOK_PLACEHOLDER,
  blockerText,
  setupFailureText,
} from '../../../lib/setup-messages';
import { WEBHOOK_INVALID_TEXT } from '../../../lib/settings-messages';
import shared from '../../settings/Settings.module.css';
import styles from '../Setup.module.css';
import type { StepProps } from '../SetupWizard';
import { callApi } from '../api';
import { ChoiceCards, Decided } from '../parts';

type Mode = 'later' | 'now';

/**
 * DiscordのWebhookのURLの形か（サーバーの判定と同じ。lib/settings-notify.ts）
 *
 * @param url - 入力したURL
 * @returns 形が合っていればtrue
 */
const isWebhookUrl = (url: string): boolean =>
  /^https:\/\/(discord|discordapp)\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(url);

/**
 * 手順6：通知。「あとで設定する／いま設定する」の2択。設定しなくても全録は始められる。
 * 「いま設定する」ではURLを入力し、「テスト通知を送る」でURLを保存して通知を1件送る。「次へ」でも保存する
 */
export function NotifyStep({ data, setControl, setSave, refresh }: StepProps) {
  const { notify } = data;
  const [mode, setMode] = useState<Mode>(notify.configured ? 'now' : 'later');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const typed = url.trim();
  // 「いま設定する」で保存できるもの：新しいURL（形が正しい）か、すでに設定済みの通知先
  const usable = typed === '' ? notify.configured : isWebhookUrl(typed);
  const blockers = stepBlockers(6, { webhookInvalid: mode === 'now' && !usable });
  const first = blockers[0];
  useEffect(() => {
    setControl({
      blocker: first === undefined ? null : blockerText(first),
      ...(mode === 'later' ? { nextLabel: SKIP_NOTIFY_LABEL } : {}),
    });
  }, [first, mode, setControl]);

  /**
   * URLを保存する（入力があるときのみ）。形が違えば理由を出す
   *
   * @returns 進めるならtrue、手順の中で理由を出し済みならfalse、下のボタンの上に出す文があればその文
   */
  const saveUrl = async (): Promise<true | false | string> => {
    if (typed === '') return true;
    const result = await callApi('PUT', '/api/settings/notify', { webhookUrl: typed }).catch(
      () => null,
    );
    if (result?.ok !== true) {
      // 形の誤りは入力欄の近くに出す
      if (result?.body?.error !== 'invalid_url') return setupFailureText(result);
      setError(WEBHOOK_INVALID_TEXT);
      return false;
    }
    setUrl('');
    return true;
  };

  const save = async (): Promise<true | false | string> => {
    setError(null);
    if (mode === 'later') {
      // 「あとで設定する」に変えたときは、設定済みの通知先を取り消す（通知は送らない）
      if (!notify.configured) return true;
      const cleared = await callApi('PUT', '/api/settings/notify', { webhookUrl: null }).catch(
        () => null,
      );
      if (cleared?.ok !== true) return setupFailureText(cleared);
      refresh();
      return true;
    }
    if (!usable) return true;
    const saved = await saveUrl();
    if (saved !== true) return saved;
    refresh();
    return true;
  };
  useEffect(() => {
    setSave(save);
    return () => {
      setSave(null);
    };
  });

  const test = async () => {
    setBusy(true);
    setError(null);
    setTested(false);
    try {
      // 試しの送信は手順の中の操作なので、失敗はボタンの近くに出す
      const saved = await saveUrl();
      if (saved !== true) {
        if (saved !== false) setError(saved);
        return;
      }
      const result = await callApi('POST', '/api/settings/notify/test');
      if (!result.ok) {
        setError(NOTIFY_TEST_FAILED_TEXT);
        return;
      }
      setTested(true);
      refresh();
    } catch {
      setError(NOTIFY_TEST_FAILED_TEXT);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p className={styles.lead}>{NOTIFY_LEAD}</p>
      <section className={shared.card} aria-labelledby="notify-heading">
        <h2 id="notify-heading" className={shared.cardTitle}>
          {NOTIFY_TITLE}
        </h2>
        <ChoiceCards
          label={NOTIFY_TITLE}
          value={mode}
          options={[
            { value: 'later', ...NOTIFY_CHOICES.later },
            { value: 'now', ...NOTIFY_CHOICES.now },
          ]}
          onChange={(next) => {
            setMode(next);
            setError(null);
          }}
        />
        {mode === 'now' ? (
          <>
            <div className={styles.row}>
              <label className={`${shared.field} ${styles.grow}`}>
                <span className={shared.fieldLabel}>{WEBHOOK_LABEL}</span>
                <input
                  className={shared.input}
                  type="password"
                  autoComplete="off"
                  value={url}
                  disabled={busy}
                  placeholder={WEBHOOK_PLACEHOLDER}
                  onChange={(event) => {
                    setUrl(event.target.value);
                    setTested(false);
                  }}
                />
              </label>
              <button
                type="button"
                className={`${shared.button} ${styles.rowEnd}`}
                disabled={busy || !usable}
                aria-busy={busy}
                onClick={() => {
                  void test();
                }}
              >
                {NOTIFY_TEST_BUTTON}
              </button>
            </div>
            {tested ? (
              <p className={shared.notice} data-tone="ok" role="status">
                {NOTIFY_TESTED_TEXT}
              </p>
            ) : (
              <p className={shared.cardNote}>
                {notify.configured && typed === '' ? NOTIFY_CONFIGURED_NOTE : NOTIFY_URL_NOTE}
              </p>
            )}
          </>
        ) : null}
        {error === null ? null : (
          <p className={shared.notice} data-tone="danger" role="alert">
            {error}
          </p>
        )}
      </section>
      <Decided>{mode === 'now' && usable ? NOTIFY_DECIDED_ON : NOTIFY_DECIDED_OFF}</Decided>
    </>
  );
}
