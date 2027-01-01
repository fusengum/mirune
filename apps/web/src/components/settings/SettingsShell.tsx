/**
 * 設定と全録の状態の画面に共通の外枠（目次、見出し、本文）。
 *
 * ユーザーの選択と管理者の確認をここで行う。
 *
 * @see docs/design/users.md
 * @see docs/design/settings-rethink.md §1
 * @module
 */

import Link from 'next/link';
import type { ReactNode } from 'react';
import { requireViewer } from '../../lib/current-user';
import { getDb } from '../../lib/db';
import { howItWorksFigure } from '../../lib/how-it-works';
import { loadFigureChannels } from '../../lib/how-it-works-server';
import { loadStoreMode } from '../../lib/store-mode';
import { SETTINGS_BACK_LABEL, sectionHref, sectionIndex } from '../../lib/settings-nav';
import {
  SETTINGS_PIN_SETUP_LINK,
  SETTINGS_PIN_SETUP_TEXT,
  SETTINGS_PIN_SETUP_TITLE,
  SETTINGS_ADMIN_ONLY_BACK,
  SETTINGS_ADMIN_ONLY_TEXT,
  SETTINGS_ADMIN_ONLY_TITLE,
} from '../../lib/viewer-messages';
import { loadViewers } from '../../lib/viewers';
import { AppShell } from '../AppShell';
import { BackBand } from '../BackBand';
import { HowItWorksLink, HowItWorksProvider } from './HowItWorks';
import styles from './Settings.module.css';
import { SettingsMain } from './SettingsMain';
import { type SettingsSectionId, SettingsNav } from './SettingsNav';

/**
 * 設定と全録の状態の外枠を表示する。PCは左に目次、右に中身。スマホは目次を出さず、概要が目次の代わり（管理者の下の画面には「設定」へ戻るバー）。
 * 「全録のしくみ」の図は、ここで今の設定の日数を読んで用意し、目次の最後と説明の末尾のリンクから重ねて開く。
 */
export async function SettingsShell({
  active,
  title,
  lead,
  leadHowItWorks = false,
  path,
  back,
  children,
}: {
  /** 開いている項目 */
  active: SettingsSectionId;
  /** 画面の見出し */
  title: string;
  /** 見出しの下の説明 */
  lead?: string;
  /** 説明の末尾に「全録のしくみ」を開くリンクを付ける */
  leadHowItWorks?: boolean;
  /** ユーザーを選択したあとに戻るパス。目次の項目と同じ画面なら省く */
  path?: string;
  /** スマホの戻るバーの戻る先。目次の項目の下の画面なら、その項目へ戻す（省くと「設定」） */
  back?: { href: string; label: string };
  /** 設定の中身 */
  children: ReactNode;
}) {
  // 設定は管理者だけが見られ、変更できる（docs/design/users.md §20.6）。ユーザーが0人（初期設定の直後）なら通し、
  // 1人以上いて未選択なら、中身を描く前にユーザーを選ぶ画面へ移す。
  // 全録の状態・処理の状況・ライセンスは、設定の値ではない情報なので、標準ユーザーにも見せる（目次は出さない）
  const user =
    (await loadViewers()).length === 0 ? null : await requireViewer(path ?? sectionHref(active));
  const admin = user === null || user.isAdmin;
  const shared = ['status', 'processing', 'licenses'].includes(active);
  if (!admin && !shared) {
    // 標準ユーザーが直接開いたとき：設定の中身は描かず、案内だけを出す（APIも403）
    return (
      <AppShell active="">
        <main className={styles.main}>
          <h1 className={styles.heading}>{SETTINGS_ADMIN_ONLY_TITLE}</h1>
          <p className={styles.lead}>{SETTINGS_ADMIN_ONLY_TEXT}</p>
          <p>
            <Link href="/">{SETTINGS_ADMIN_ONLY_BACK}</Link>
          </p>
        </main>
      </AppShell>
    );
  }
  // PINのまだない管理者（移行の直後）は、PINを設定するまで変更できない（入力を無効にして案内する）
  const needsPin = user?.isAdmin === true && !user.hasPin;
  const restricted = needsPin && !shared;
  const readOnly = restricted && active !== 'overview';
  const [figureChannels, storeMode] = await Promise.all([
    loadFigureChannels(getDb()),
    loadStoreMode(getDb()),
  ]);
  const figure = howItWorksFigure(figureChannels, storeMode);
  return (
    <AppShell
      active="settings"
      band={
        // 標準ユーザーには戻る先の「設定」がないので出さない
        active === 'overview' || !admin ? undefined : (
          <BackBand
            href={back?.href ?? '/settings'}
            label={back?.label ?? SETTINGS_BACK_LABEL}
            phoneOnly
          />
        )
      }
    >
      <HowItWorksProvider figure={figure}>
        <div className={admin ? styles.layout : styles.layoutSolo}>
          {admin ? <SettingsNav active={active} admin={admin} /> : null}
          <SettingsMain key={active} index={sectionIndex(active)}>
            <h1 className={styles.heading}>{title}</h1>
            {lead === undefined ? null : (
              <p className={styles.lead}>
                {lead}
                {leadHowItWorks ? <HowItWorksLink /> : null}
              </p>
            )}
            {restricted ? (
              <div className={styles.notice} data-tone="warn" role="note">
                <b>{SETTINGS_PIN_SETUP_TITLE}</b>
                <br />
                {SETTINGS_PIN_SETUP_TEXT} <Link href="/user">{SETTINGS_PIN_SETUP_LINK}</Link>
              </div>
            ) : null}
            {/* 入力を無効にする（fieldsetの中のボタンと欄はまとめて押せない）。リンクと開閉は使える */}
            <fieldset className={styles.readOnlyGroup} disabled={readOnly}>
              {children}
            </fieldset>
          </SettingsMain>
        </div>
      </HowItWorksProvider>
    </AppShell>
  );
}
