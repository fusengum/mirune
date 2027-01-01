/**
 * 設定の目次（PCの左側）。
 *
 * @see docs/design/settings-rethink.md §1
 * @module
 */

import Link from 'next/link';
import { SETTINGS_NAV_LABEL, buildNavModel } from '../../lib/settings-nav';
import type { SettingsSectionId } from '../../lib/settings-nav';
import { GlideBackground } from '../Glide';
import { HowItWorksNavButton } from './HowItWorks';
import styles from './Settings.module.css';
import { SettingsIcon } from './SettingsIcon';
import { SettingsNavScroller } from './SettingsNavScroller';

export type { SettingsSectionId };

/**
 * 設定の目次を表示する。PCは左に、ふだん使う項目と、たたんだ「詳しい設定」。
 * スマホでは出さず、概要の「すべての設定」を目次の代わりにする。
 */
export function SettingsNav({
  active,
  admin,
}: {
  /** 開いている項目 */
  active: SettingsSectionId;
  /** 管理者か（管理者のみの項目を出すかどうか） */
  admin: boolean;
}) {
  const model = buildNavModel(active, admin);
  return (
    <SettingsNavScroller label={SETTINGS_NAV_LABEL}>
      {model.groups.map((group, index) => (
        <div key={group.group} style={{ display: 'contents' }}>
          {group.group === '' ? null : <div className={styles.navGroup}>{group.group}</div>}
          {group.items.map((item) => (
            <Link
              key={item.id}
              href={item.href}
              className={styles.navLink}
              {...(item.current ? { 'aria-current': 'page' as const } : {})}
            >
              {item.current ? <GlideBackground name="settings-glide" /> : null}
              <SettingsIcon path={item.iconPath} />
              {item.label}
            </Link>
          ))}
          {/* 「全録のしくみ」は「そのほか」の最後 */}
          {index === model.groups.length - 1 ? <HowItWorksNavButton /> : null}
        </div>
      ))}
      <details className={styles.navDetails} open={model.detail.open}>
        <summary className={styles.navSummary}>{model.detail.label}</summary>
        {model.detail.items.map((item) => (
          <Link
            key={item.id}
            href={item.href}
            className={styles.navLink}
            {...(item.current ? { 'aria-current': 'page' as const } : {})}
          >
            {item.current ? <GlideBackground name="settings-glide" /> : null}
            <SettingsIcon path={item.iconPath} />
            {item.label}
          </Link>
        ))}
      </details>
    </SettingsNavScroller>
  );
}
