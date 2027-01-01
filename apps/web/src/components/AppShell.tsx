/**
 * 全画面の外枠。上のメニュー（PC）、下のタブ（スマホ）、中身の幅を決める。
 *
 * 現在のユーザーと表示（通常・イマーシブ）をサーバーで読み、設定の項目は管理者にだけ出す。
 *
 * @see docs/design/layout.md
 * @see docs/design/immersive-mode.md §13.2
 * @see docs/design/users.md §20.6
 * @module
 */

import Link from 'next/link';
import type { ReactNode } from 'react';
import { Suspense } from 'react';
import { getCurrentUser } from '../lib/current-user';
import { getDisplayMode } from '../lib/display-mode-server';
import { AppIcon } from './AppIcon';
import { Glide, GlideBackground } from './Glide';
import { HeaderTone } from './immersive/HeaderTone';
import { SearchLauncher } from './immersive/SearchLauncher';
import styles from './AppShell.module.css';
import { MoreTab } from './MoreTab';
import { StatusBell } from './StatusBell';
import { ShellMoreTab, ShellViewer } from './ShellViewer';
import { immersiveTopItems, isMoreTabActive, navItems, tabItems } from './nav';

interface Props {
  /** いま開いている画面のNavItem.id */
  active: string;
  /**
   * 中身の幅の決まり（docs/design/layout.md）。既定は一覧・設定・再生などの画面の幅（--page-max-wide）。
   * `read`は検索、`full`は番組表（表を画面の幅いっぱいに置く）
   */
  width?: 'read' | 'full';
  /** メニューの直下に、画面の幅いっぱいで置くバー（戻るリンクなど）。なければ省く */
  band?: ReactNode;
  /** ページの中身 */
  children: ReactNode;
}

/**
 * 外枠。全ページの共通部分（上のメニュー、下のタブ、中身の幅）はここだけで決める（docs/design/layout.md）。
 * PCは上のメニュー、スマホは下のタブ（項目が2つ以上のとき）で、スマホは上のMiruneのバーを出さない。
 * 下のタブは5つ：先頭の4つと「その他」（予約・設定・全録の状態は、押すと下から出るシートに入る）。
 */
export async function AppShell({ active, width, band, children }: Props) {
  const showTabBar = navItems.length > 1;
  // イマーシブの上のメニュー（docs/design/immersive-mode.md §13.2）：項目はホーム・番組表・録画一覧の3つ。検索は右のボタン、
  // ほかの行き先はユーザーの丸のメニューに置く。選んでいる項目の下線が滑る。ホームでは、スクロールすると背景が透明から暗く変わる
  const immersive = (await getDisplayMode()) === 'immersive';
  const overHero = immersive && active === 'home';
  // 設定は管理者にだけ出す（ユーザーがまだいないときも出す。docs/design/users.md §20.6）
  const user = await getCurrentUser();
  const showSettings = user === null || user.isAdmin;
  const menuItems = (immersive ? immersiveTopItems : navItems).filter(
    (item) => showSettings || item.id !== 'settings',
  );
  return (
    <div
      className={[
        styles.shell,
        showTabBar ? styles.hasTabBar : '',
        overHero ? styles.overHero : '',
        width === undefined ? '' : styles[width],
      ]
        .filter((name) => name !== '')
        .join(' ')}
    >
      <header
        className={styles.header}
        data-view-transition="app-header"
        {...(overHero ? { 'data-over-hero': '' } : {})}
      >
        {overHero ? <HeaderTone /> : null}
        <Link href="/" className={styles.brand}>
          <AppIcon className={styles.brandIcon} />
          Mirune
        </Link>
        <nav className={styles.nav} aria-label="メイン">
          {menuItems.map((item) => (
            <Link
              key={item.id}
              href={item.href}
              className={styles.navLink}
              {...(item.id === active ? { 'aria-current': 'page' as const } : {})}
            >
              {/* イマーシブは背景ではなく下線が滑る（下の Glide） */}
              {item.id === active && !immersive ? <GlideBackground name="nav-glide" /> : null}
              {item.label}
              {immersive && item.id === active ? (
                <Glide name="immersive-nav-underline">
                  <span className={styles.underline} aria-hidden="true" />
                </Glide>
              ) : null}
            </Link>
          ))}
        </nav>
        <div className={styles.spacer} />
        {immersive ? (
          <SearchLauncher
            className={styles.searchButton ?? ''}
            onSearchPage={active === 'search'}
          />
        ) : null}
        <StatusBell />
        <Suspense fallback={null}>
          <ShellViewer immersive={immersive} />
        </Suspense>
      </header>

      {band ?? null}

      <div className={styles.content}>{children}</div>

      {showTabBar ? (
        <nav
          className={styles.tabBar}
          aria-label="メイン（スマホ）"
          data-view-transition="app-tab-bar"
        >
          {tabItems.map((item) => (
            <Link
              key={item.id}
              href={item.href}
              className={styles.tab}
              {...(item.id === active ? { 'aria-current': 'page' as const } : {})}
            >
              {/* イマーシブは、選んだタブへ淡い青の背景が滑る */}
              {immersive && item.id === active ? (
                <GlideBackground name="immersive-tab-glide" />
              ) : null}
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d={item.iconPath} />
              </svg>
              {item.label}
            </Link>
          ))}
          <Suspense
            fallback={
              <MoreTab
                className={styles.tab}
                active={isMoreTabActive(active)}
                immersive={immersive}
              />
            }
          >
            <ShellMoreTab
              className={styles.tab}
              active={isMoreTabActive(active)}
              immersive={immersive}
            />
          </Suspense>
        </nav>
      ) : null}
    </div>
  );
}
