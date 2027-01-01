/**
 * 通知先（Discord）の設定フォームとテスト通知。
 *
 * 設定のAPIへ保存・テスト送信する。値は画面に出さない。
 *
 * @module
 */

'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { displayText, SIGNAL_DIGEST_HOUR_JST } from '@mirune/shared/domain';
import { formatStart } from '../../lib/format';
import {
  SAVE_FAILED_TEXT,
  WEBHOOK_CLEARED_TEXT,
  WEBHOOK_INVALID_TEXT,
  WEBHOOK_SET_TEXT,
  WEBHOOK_TEST_NO_URL_TEXT,
  WEBHOOK_TEST_SENT_TEXT,
  signalErrorNote,
} from '../../lib/settings-messages';
import type { NotifySettings } from '../../lib/settings-notify';
import styles from './Settings.module.css';

/** 項目のあいだの全角の空白 */
const GAP = '\u3000';

/**
 * Discordの通知先（Webhook）の設定とテスト通知を表示する。値は画面に出さず、「設定済み」かどうかのみ表示する。
 * 初期設定ウィザードは、同じAPIを自分の画面（通知の手順の選択カード）から呼ぶ。
 */
export function NotifyForm({
  settings,
}: {
  /** 現在の通知の設定 */
  settings: NotifySettings;
}) {
  const router = useRouter();
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'danger' | 'warn'; text: string } | null>(
    null,
  );

  const request = async (
    run: () => Promise<Response>,
    onOk: (body: Record<string, unknown> | null, status: number) => string,
    onFail?: (body: Record<string, unknown> | null, status: number) => string,
  ) => {
    setBusy(true);
    setResult(null);
    try {
      const response = await run();
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      if (!response.ok) {
        setResult({ tone: 'danger', text: onFail?.(body, response.status) ?? SAVE_FAILED_TEXT });
        return;
      }
      setResult({ tone: 'ok', text: onOk(body, response.status) });
      setUrl('');
      router.refresh();
    } catch {
      setResult({ tone: 'danger', text: SAVE_FAILED_TEXT });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section className={styles.card} aria-labelledby="webhook-heading">
        <h2 id="webhook-heading" className={styles.cardTitle}>
          Discordの通知先
        </h2>
        <p className={styles.cardNote}>
          エラーや受信の乱れ（ドロップ）、変換の失敗や遅れ、空き容量の不足、全録の停止などをDiscordに通知します。Discordのチャンネルの設定で作成したWebhookのURLを入力してください。入力した値は保存後に表示されません。
        </p>
        <p className={settings.configured ? styles.ok : styles.muted} role="status">
          {settings.configured
            ? '通知先は設定済みです。'
            : '通知先は未設定です。通知は記録のみ行われます。'}
        </p>
        <>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>
              WebhookのURL（https://discord.com/api/webhooks/… で始まるもの）
            </span>
            <input
              className={styles.input}
              type="password"
              autoComplete="off"
              value={url}
              disabled={busy}
              placeholder={settings.configured ? '新しいURLに変更するときのみ入力' : ''}
              onChange={(event) => {
                setUrl(event.target.value);
              }}
            />
          </label>
          <div className={styles.actions}>
            <button
              type="button"
              className={`${styles.button} ${styles.primary}`}
              disabled={busy || url.trim() === ''}
              onClick={() => {
                void request(
                  () =>
                    fetch('/api/settings/notify', {
                      method: 'PUT',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ webhookUrl: url.trim() }),
                    }),
                  () => WEBHOOK_SET_TEXT,
                  (body) =>
                    body?.error === 'invalid_url' ? WEBHOOK_INVALID_TEXT : SAVE_FAILED_TEXT,
                );
              }}
            >
              通知先を保存
            </button>
            <button
              type="button"
              className={styles.button}
              disabled={busy || !settings.configured}
              onClick={() => {
                void request(
                  () => fetch('/api/settings/notify/test', { method: 'POST' }),
                  () => WEBHOOK_TEST_SENT_TEXT,
                  (_, status) => (status === 409 ? WEBHOOK_TEST_NO_URL_TEXT : SAVE_FAILED_TEXT),
                );
              }}
            >
              テスト通知を送信する
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.dangerButton}`}
              disabled={busy || !settings.configured}
              onClick={() => {
                void request(
                  () =>
                    fetch('/api/settings/notify', {
                      method: 'PUT',
                      headers: { 'content-type': 'application/json' },
                      body: JSON.stringify({ webhookUrl: null }),
                    }),
                  () => WEBHOOK_CLEARED_TEXT,
                );
              }}
            >
              通知先を削除
            </button>
          </div>
        </>

        {result === null ? null : (
          <p className={styles.notice} data-tone={result.tone} data-toast="" role="status">
            {result.text}
          </p>
        )}
      </section>

      <section className={styles.card} aria-labelledby="recent-heading">
        <h2 id="recent-heading" className={styles.cardTitle}>
          最近の通知
        </h2>
        <p className={styles.cardNote}>
          {signalErrorNote(settings.signalErrorPerMinute, SIGNAL_DIGEST_HOUR_JST)}
        </p>
        {settings.recent.length === 0 ? (
          <p className={styles.muted}>まだ通知はありません。</p>
        ) : (
          <ul className={styles.list}>
            {settings.recent.map((n) => (
              <li key={n.id} className={styles.listItem}>
                <div className={styles.listBody}>
                  <span className={styles.strong}>{n.title}</span>
                  <span className={styles.muted}>
                    {formatStart(n.at)}
                    {GAP}
                    {n.sent ? '送信済み' : '未送信（記録のみ）'}
                  </span>
                  <span>{displayText(n.message)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
