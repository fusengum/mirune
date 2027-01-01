/**
 * 設定の概要の画面（`/settings`）の中身。
 *
 * @see docs/design/settings-rethink.md §4
 * @module
 */

import Link from 'next/link';
import { AsideIcon, asideLinkClass } from '../AsideLink';
import { SETTINGS_NAV_LABEL, allSettingsGroups, iconPathForHref } from '../../lib/settings-nav';
import {
  ATTENTION_NONE,
  ATTENTION_TITLE,
  CAPACITY_LABEL,
  CURRENT_SETTINGS_LABEL,
  type CurrentRow,
  SHORTCUTS_TITLE,
  type Overview,
} from '../../lib/settings-overview';
import type { ResultBand } from '../../lib/settings-summary';
import { HowItWorksLink } from './HowItWorks';
import styles from './Overview.module.css';
import shared from './Settings.module.css';
import { SettingsIcon } from './SettingsIcon';

/**
 * 設定の概要を表示する。現在の設定（項目ごとの値と容量の目盛り）、確認が必要な項目、
 * よく行う変更の近道。スマホでは近道の代わりに、目次と同じ区画で項目を並べる。
 */
export function SettingsOverview({
  overview,
  rows,
  band,
  admin,
}: {
  /** 確認が必要な項目と、よく行う変更の近道 */
  overview: Overview;
  /** 「現在の設定」の行 */
  rows: readonly CurrentRow[];
  /** 現在の設定の結果（文と容量の目盛り） */
  band: ResultBand;
  /** 管理者か（管理者のみの項目を出すかどうか） */
  admin: boolean;
}) {
  const links = allSettingsGroups(admin);
  return (
    <>
      <section className={shared.card} aria-labelledby="current-heading">
        <div className={styles.cardHead}>
          <h2 id="current-heading" className={shared.cardTitle}>
            {CURRENT_SETTINGS_LABEL}
          </h2>
          <HowItWorksLink aside />
        </div>
        <dl className={styles.current}>
          {rows.map((row) => (
            <div key={row.id} className={styles.currentRow}>
              <dt>{row.label}</dt>
              <dd>
                <b>{row.value}</b>
                {row.note === null ? null : <span className={styles.note}>{row.note}</span>}
              </dd>
            </div>
          ))}
          {band.meters.length === 0 ? null : (
            <div className={styles.currentRow}>
              <dt>{CAPACITY_LABEL}</dt>
              <dd className={styles.meters}>
                {band.meters.map((meter) => (
                  <span
                    key={meter.label}
                    className={styles.meter}
                    data-over={meter.over ? '' : undefined}
                  >
                    {/* 録画先と保存先が別のディスクのときは、どちらの目盛りかを添える */}
                    {band.meters.length > 1 ? (
                      <span className={styles.meterLabel}>{meter.label}</span>
                    ) : null}
                    <b>{meter.text}</b>
                    <span className={styles.meterBar} aria-hidden="true">
                      <i
                        style={{
                          width: `${meter.capBytes > 0 ? Math.min(100, (meter.usedBytes / meter.capBytes) * 100) : 100}%`,
                        }}
                      />
                    </span>
                  </span>
                ))}
              </dd>
            </div>
          )}
        </dl>
        {band.notices.map((notice) => (
          <p
            key={notice.text}
            className={shared.notice}
            data-tone={notice.tone}
            role={notice.tone === 'danger' ? 'alert' : 'status'}
          >
            {notice.text}
          </p>
        ))}
      </section>
      <section className={shared.card} aria-labelledby="attention-heading">
        <h2 id="attention-heading" className={shared.cardTitle}>
          {ATTENTION_TITLE}
        </h2>
        {overview.attention.length === 0 ? (
          <p className={shared.notice} data-tone="ok" role="status">
            {ATTENTION_NONE}
          </p>
        ) : (
          <div className={styles.attention}>
            {overview.attention.map((item) => (
              <p
                key={item.text}
                className={shared.notice}
                data-tone={item.tone}
                role={item.tone === 'danger' ? 'alert' : 'status'}
              >
                {item.text}
              </p>
            ))}
            {/* 行き先が同じ案内は、リンクを1つにまとめる */}
            {[...new Map(overview.attention.map((i) => [i.href, i])).values()].map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className={`${styles.attentionLink} ${asideLinkClass}`}
              >
                <AsideIcon icon="next" />
                {item.linkLabel}
              </Link>
            ))}
          </div>
        )}
      </section>
      <section className={`${shared.card} ${styles.shortcuts}`} aria-labelledby="shortcuts-heading">
        <h2 id="shortcuts-heading" className={shared.cardTitle}>
          {SHORTCUTS_TITLE}
        </h2>
        <div className={styles.rows}>
          {overview.shortcuts.map((shortcut) => {
            const iconPath = iconPathForHref(shortcut.href);
            return (
              <Link key={shortcut.id} href={shortcut.href} className={styles.row}>
                {iconPath === null ? null : (
                  <SettingsIcon path={iconPath} className={styles.rowIcon} />
                )}
                <span className={styles.rowBody}>
                  <span className={styles.rowTitle}>{shortcut.title}</span>
                  <span className={styles.rowSub}>{shortcut.current}</span>
                </span>
              </Link>
            );
          })}
        </div>
      </section>
      {/* スマホの目次の代わり。PCでは左の目次があるので出さない */}
      <nav className={styles.allSettings} aria-label={SETTINGS_NAV_LABEL}>
        {links.groups.map((group) => (
          <section key={group.group} className={shared.card} aria-label={group.group}>
            <h2 className={styles.groupTitle}>{group.group}</h2>
            <div className={styles.rows}>
              {group.links.map((link) => (
                <Link key={link.href} href={link.href} className={styles.row}>
                  <SettingsIcon path={link.iconPath} className={styles.rowIcon} />
                  <span className={styles.rowBody}>
                    <span className={styles.rowTitle}>{link.label}</span>
                  </span>
                </Link>
              ))}
            </div>
          </section>
        ))}
        <details className={`${shared.card} ${styles.detailGroup}`}>
          <summary className={styles.row}>
            <span className={styles.rowBody}>
              <span className={styles.rowTitle}>{links.detail.group}</span>
            </span>
          </summary>
          <div className={styles.rows}>
            {links.detail.links.map((link) => (
              <Link key={link.href} href={link.href} className={styles.row}>
                <SettingsIcon path={link.iconPath} className={styles.rowIcon} />
                <span className={styles.rowBody}>
                  <span className={styles.rowTitle}>{link.label}</span>
                </span>
              </Link>
            ))}
          </div>
        </details>
      </nav>
    </>
  );
}
