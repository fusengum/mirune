/**
 * CMスキップの局のページ。使用中のロゴ、前のロゴ、ロゴの作成の手順を表示する。
 *
 * @see docs/design/cm-detection.md §4.15
 * @module
 */
'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { CmLogoDetail, CmSkipChannel, CmSkipRecording } from '../../../lib/cm-skip';
import { actionErrorText, channelHref, logoFileUrl } from '../../../lib/cm-skip-flow';
import {
  ACTIVATED_AT_LABEL,
  ACTIVE_TITLE,
  CREATE_LABEL,
  CREATE_NOTE,
  CREATE_TITLE,
  DELETE_CONFIRM_LABEL,
  DELETE_DIALOG_TITLE,
  DELETE_LABEL,
  DELETED_NOTICE,
  IMPORT_PICTURE_ALT,
  LOGO_PICTURE_ALT,
  MISMATCH_TEXT,
  PREVIOUS_TITLE,
  RATE_LABEL,
  RECREATE_LABEL,
  ROLLBACK_LABEL,
  SEE_RESULT_LABEL,
  STOP_DIALOG_TITLE,
  STOP_LABEL,
  deleteDialogLines,
  formatMonthDay,
  matchRateText,
  previousLine,
  rolledBackNotice,
  stopDialogLines,
  stoppedNotice,
} from '../../../lib/cm-skip-messages';
import { replaceQuery } from '../../../lib/replace-query';
import { callApi } from '../../setup/api';
import { ConfirmDialog } from '../ConfirmDialog';
import shared from '../Settings.module.css';
import styles from './CmSkip.module.css';
import type { LogoJob } from './CmLogoWizard';
import { LogoDataPicture } from './LogoPicture';

/** 開いている確認ダイアログ。開いていなければ`null` */
type Dialog = { kind: 'stop' } | { kind: 'delete'; id: number; createdAt: string } | null;

/** ロゴの作成の手順（範囲を選ぶ部品を含む）は、開いたときに読み込む */
const CmLogoWizard = dynamic(() => import('./CmLogoWizard').then((m) => m.CmLogoWizard));

/**
 * 局のページを表示する。使用中のロゴ、前のロゴ、ロゴの作成（手順）を出す。
 * 作成の手順は、作っているロゴがあるか、「ロゴを作る」「作り直す」で開く。
 */
export function CmSkipChannelPanel({
  channel,
  activeLogo,
  initialLogo,
  initialJob,
  recordings,
  startNew,
}: {
  /** 対象の局 */
  channel: CmSkipChannel;
  /** 使用中のロゴ。なければ`null` */
  activeLogo: CmLogoDetail | null;
  /** 作っているロゴ。なければ`null` */
  initialLogo: CmLogoDetail | null;
  /** 作っているロゴの解析ジョブ。なければ`null` */
  initialJob: LogoJob;
  /** ロゴを作る録画の候補 */
  recordings: readonly CmSkipRecording[];
  /** URLの`?new=1`で開いたとき`true`。ロゴの作成の手順を最初から開く */
  startNew: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(initialLogo !== null || startNew || channel.active === null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'ok' | 'danger'; text: string } | null>(null);
  const active = channel.active;

  const post = async (method: 'POST' | 'DELETE', url: string, done: string) => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await callApi(method, url);
      setMessage(
        result.ok
          ? { tone: 'ok', text: done }
          : { tone: 'danger', text: actionErrorText(result.status, result.body?.error) },
      );
      router.refresh();
    } catch {
      setMessage({ tone: 'danger', text: actionErrorText(0, undefined) });
    } finally {
      setBusy(false);
      setDialog(null);
    }
  };

  return (
    <>
      {message === null ? null : (
        <p className={shared.notice} data-tone={message.tone} role="status">
          {message.text}
        </p>
      )}
      {active === null ? null : (
        <section className={shared.card} aria-labelledby="cm-active">
          <h2 id="cm-active" className={shared.cardTitle}>
            {ACTIVE_TITLE}
          </h2>
          {channel.mismatchSince === null ? null : (
            <p className={shared.notice} data-tone="warn">
              {MISMATCH_TEXT}
            </p>
          )}
          <div className={styles.activeBody}>
            {activeLogo?.scan != null ? (
              // eslint-disable-next-line @next/next/no-img-element -- 認証つきの口から配る画像
              <img
                className={styles.activeImage}
                src={logoFileUrl(activeLogo.id, activeLogo.scan.preview)}
                alt={LOGO_PICTURE_ALT}
              />
            ) : activeLogo?.imported != null ? (
              <LogoDataPicture
                logoId={activeLogo.id}
                alt={IMPORT_PICTURE_ALT}
                className={styles.activeCanvas}
              />
            ) : null}
            <dl className={shared.facts}>
              <div className={shared.fact}>
                <dt>{ACTIVATED_AT_LABEL}</dt>
                <dd>
                  {active.activatedAt === null ? '—' : formatMonthDay(new Date(active.activatedAt))}
                </dd>
              </div>
              <div className={shared.fact}>
                <dt>{RATE_LABEL}</dt>
                <dd>{matchRateText(active.matchRate)}</dd>
              </div>
            </dl>
          </div>
          <div className={shared.actions}>
            <Link
              href={channelHref(channel.channelId, `?logo=${active.id}`)}
              className={shared.button}
            >
              {SEE_RESULT_LABEL}
            </Link>
            <button
              type="button"
              className={`${shared.button} ${shared.dangerButton}`}
              disabled={busy}
              onClick={() => {
                setDialog({ kind: 'stop' });
              }}
            >
              {STOP_LABEL}
            </button>
          </div>
        </section>
      )}

      {open ? (
        <CmLogoWizard
          key={initialLogo?.id ?? 'new'}
          channelId={channel.channelId}
          initialLogo={initialLogo}
          initialJob={initialJob}
          recordings={recordings}
        />
      ) : (
        <section className={shared.card} aria-labelledby="cm-create">
          <h2 id="cm-create" className={shared.cardTitle}>
            {CREATE_TITLE}
          </h2>
          <p className={shared.cardNote}>{CREATE_NOTE}</p>
          <div className={shared.actions}>
            <button
              type="button"
              className={`${shared.button} ${channel.mismatchSince === null ? '' : shared.primary}`}
              onClick={() => {
                replaceQuery('?new=1');
                setOpen(true);
              }}
            >
              {active === null ? CREATE_LABEL : RECREATE_LABEL}
            </button>
          </div>
        </section>
      )}

      {channel.previous.length === 0 ? null : (
        <section className={shared.card} aria-labelledby="cm-previous">
          <h2 id="cm-previous" className={shared.cardTitle}>
            {PREVIOUS_TITLE}
          </h2>
          <ul className={shared.list}>
            {channel.previous.map((logo) => (
              <li key={logo.id} className={styles.row}>
                <div className={styles.rowBody}>
                  <span className={styles.rowName}>{previousLine(logo.createdAt)}</span>
                  <span className={styles.rowStatus} data-tone="muted">
                    {RATE_LABEL}
                    {matchRateText(logo.matchRate)}
                  </span>
                </div>
                <div className={shared.actions}>
                  <Link
                    href={channelHref(channel.channelId, `?logo=${logo.id}`)}
                    className={shared.button}
                  >
                    {SEE_RESULT_LABEL}
                  </Link>
                  <>
                    <button
                      type="button"
                      className={shared.button}
                      disabled={busy}
                      onClick={() =>
                        void post(
                          'POST',
                          `/api/settings/cm-skip/logos/${logo.id}/activate`,
                          rolledBackNotice(channel.name),
                        )
                      }
                    >
                      {ROLLBACK_LABEL}
                    </button>
                    <button
                      type="button"
                      className={`${shared.button} ${shared.dangerButton}`}
                      disabled={busy}
                      onClick={() => {
                        setDialog({ kind: 'delete', id: logo.id, createdAt: logo.createdAt });
                      }}
                    >
                      {DELETE_LABEL}
                    </button>
                  </>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <ConfirmDialog
        open={dialog !== null}
        title={dialog?.kind === 'delete' ? DELETE_DIALOG_TITLE : STOP_DIALOG_TITLE}
        lines={
          dialog?.kind === 'delete'
            ? deleteDialogLines(dialog.createdAt)
            : stopDialogLines(channel.name)
        }
        confirmLabel={dialog?.kind === 'delete' ? DELETE_CONFIRM_LABEL : STOP_LABEL}
        danger
        busy={busy}
        onConfirm={() => {
          if (dialog?.kind === 'delete') {
            void post('DELETE', `/api/settings/cm-skip/logos/${dialog.id}`, DELETED_NOTICE);
          } else {
            void post(
              'POST',
              `/api/settings/cm-skip/channels/${channel.channelId}/stop`,
              stoppedNotice(channel.name),
            );
          }
        }}
        onCancel={() => {
          setDialog(null);
        }}
      />
    </>
  );
}
