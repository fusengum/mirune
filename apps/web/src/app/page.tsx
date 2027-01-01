/**
 * `/` ホームの画面。上から、異常のときだけの1行、大きなメニュー、続きから視聴・新しく録画された番組の入口を並べる。
 *
 * @see docs/design/home.md
 * @module
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { AppShell } from '../components/AppShell';
import { AsideIcon, asideLinkClass } from '../components/AsideLink';
import { DismissAlertButton } from '../components/DismissAlertButton';
import { EmptyState } from '../components/EmptyState';
import { HomeNotice } from '../components/HomeNotice';
import { UpdatingNotice } from '../components/UpdatingNotice';
import { HomeTile } from '../components/HomeTile';
import { HomeTopBar } from '../components/HomeTopBar';
import { ImmersiveHome } from '../components/immersive/ImmersiveHome';
import { SeriesRow } from '../components/SeriesRow';
import { navItems } from '../components/nav';
import { requireViewer } from '../lib/current-user';
import { riseStyle } from '../lib/rise';
import { getDb } from '../lib/db';
import { getDisplayMode } from '../lib/display-mode-server';
import { loadHomeData } from '../lib/home';
import { HOME_CARD_MAX, buildImmersiveHome, homeAlert } from '../lib/immersive-home';
import { loadAlwaysKeepRow, loadGenreGroups, loadRecentPool } from '../lib/immersive-home-data';
import {
  CONTINUE_TITLE,
  FREQUENT_SERIES_TITLE,
  HOME_FREQUENT_ROWS,
  HOME_MENU,
  RECENT_MORE_LABEL,
  NO_CHANNELS_TEXT,
  RECENT_EMPTY,
  RECENT_TITLE,
  STATUS_LINK_LABEL_ALERT,
  dismissibleKeys,
} from '../lib/home-messages';
import {
  flattenFrequent,
  loadFrequentSeries,
  loadRecommendations,
  recordShown,
} from '../lib/recommendations';
import { RECOMMEND_HREF, SHOW_ALL } from '../lib/recommend-messages';
import { type ProgramListItem, loadProgramItems } from '../lib/programs';
import { requireSetupDone } from '../lib/setup-state';
import { loadStoreMode } from '../lib/store-mode';
import styles from './page.module.css';

export const metadata: Metadata = { title: { absolute: 'Mirune' } };
export const dynamic = 'force-dynamic';

/** 入口の1区画：見出し、右のリンク、番組のカード（検索と同じカード。PCは4列、スマホは2列で折り返す） */
function Entry({
  title,
  section,
  more,
  items,
  empty,
  drStore,
}: {
  title: string;
  section: 'continue' | 'recent';
  more: ReactNode;
  items: ProgramListItem[];
  /** 番組がないときの案内。nullなら区画ごと出さない */
  empty: string | null;
  /** DR（放送画質）のまま残す間か（カードに「DRのみ」を出さない） */
  drStore: boolean;
}) {
  if (items.length === 0 && empty === null) return null;
  return (
    <section className={styles.entry} aria-labelledby={`entry-${title}`}>
      <div className={styles.entryHead}>
        <h2 id={`entry-${title}`} className={styles.entryTitle}>
          {title}
        </h2>
        <span className={styles.entryLinks}>{more}</span>
      </div>
      {items.length === 0 ? (
        <EmptyState>{empty}</EmptyState>
      ) : (
        <ul
          className="m-0 grid list-none grid-cols-2 gap-x-2.5 gap-y-4 px-4 pt-3 pc:grid-cols-4 pc:gap-x-4 pc:gap-y-5 pc:p-0"
          aria-label={title}
        >
          {items.map((item) => (
            <HomeTile key={item.id} item={item} section={section} drStore={drStore} />
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * ホーム。
 * 上から、異常のときだけ赤い1行（「全録の状態」への入口）、大きなメニュー、
 * 入口（続きから視聴、新しく録画された番組）。番組のカードは検索と同じ部品。
 */
export default async function HomePage() {
  await requireSetupDone();
  const user = await requireViewer('/');

  const db = getDb();
  const mode = await getDisplayMode();
  // イマーシブ：看板と横に流れる行のホーム（docs/design/immersive-mode.md §13.2、§15）。データは通常の表示と同じものに、ジャンル別と毎回残すシリーズを足す
  if (mode === 'immersive') {
    const now = new Date();
    const [data, picks, pool, genres, alwaysKeep] = await Promise.all([
      loadHomeData(db, user.id),
      loadRecommendations(db, user.id, now),
      loadRecentPool(db, user.id),
      loadGenreGroups(db, user.id),
      loadAlwaysKeepRow(db, user.id),
    ]);
    const frequentRows = flattenFrequent(picks.frequent, HOME_CARD_MAX);
    const frequentItems = new Map(
      (
        await loadProgramItems(
          db,
          frequentRows.map((row) => row.targetProgramId),
          user.id,
        )
      ).map((item) => [item.id, item]),
    );
    const home = buildImmersiveHome({
      continueItems: data.continueWatching,
      recommendHero: picks.hero,
      recommendPicks: picks.pick,
      frequent: frequentRows.flatMap((row) => {
        const item = frequentItems.get(row.targetProgramId);
        return item === undefined
          ? []
          : [{ name: row.name, meta: row.meta, playableCount: row.playableCount, item }];
      }),
      recent: pool,
      genres,
      series: alwaysKeep,
    });
    // 並べた番組を残す（出ても開かれない番組を下げる材料。記録の失敗で画面を出せなくしない）。
    // 通常の表示のおすすめの画面と同じく、実際に並べたものだけを渡す
    const shown = new Set(home.shownRecommend);
    if (!picks.noPlayable) {
      await recordShown(db, user.id, now, {
        ...picks,
        hero: picks.hero !== null && shown.has(picks.hero.item.id) ? picks.hero : null,
        pick: picks.pick.filter((row) => shown.has(row.item.id)),
        frequent: [],
        keyword: { ...picks.keyword, rows: [] },
      }).catch(() => undefined);
    }
    return (
      <AppShell active="home" width="full">
        <ImmersiveHome home={home} alert={homeAlert(data.status)} emptyText={RECENT_EMPTY} />
      </AppShell>
    );
  }
  const [data, frequent, storeMode] = await Promise.all([
    loadHomeData(db, user.id),
    loadFrequentSeries(db, user.id, HOME_FREQUENT_ROWS),
    loadStoreMode(db),
  ]);
  const drStore = storeMode === 'dr';
  const { status } = data;
  const alert = status.alerts.length > 0;
  const dismissKeys = dismissibleKeys(status);
  // 設定は上のメニューと同じく管理者にだけ出す（docs/design/users.md §20.6）
  const menu = HOME_MENU.filter((entry) => user.isAdmin || entry.id !== 'settings');

  return (
    <AppShell active="home">
      <div className={styles.page}>
        <HomeTopBar />
        {status.noChannels ? (
          <p className={`${styles.notice} rise`} style={riseStyle(0)} role="status">
            {NO_CHANNELS_TEXT}
            <Link href="/settings/recording" className={styles.noticeLink}>
              全録の設定
            </Link>
          </p>
        ) : null}
        {alert ? (
          <div
            role="alert"
            className="rise flex flex-wrap items-center gap-x-4 gap-y-2 rounded-control bg-danger-bg px-4 py-3 text-small text-danger"
            style={riseStyle(0)}
          >
            <span className="min-w-0 flex-1 basis-60 font-bold">{status.alerts.join(' ')}</span>
            <Link href={status.href} className="flex-none font-bold text-danger! underline">
              {STATUS_LINK_LABEL_ALERT}
            </Link>
            {dismissKeys.length > 0 ? <DismissAlertButton keys={dismissKeys} /> : null}
          </div>
        ) : null}

        <UpdatingNotice initial={status.updating} />

        {status.notices.map((notice) => (
          <HomeNotice key={notice.key} notice={notice} />
        ))}

        <nav className={styles.menu} aria-label="メインメニュー">
          {menu.map((entry, index) => {
            const icon =
              ('iconPath' in entry
                ? entry.iconPath
                : navItems.find((item) => item.id === entry.id)?.iconPath) ?? '';
            return (
              <Link
                key={entry.id}
                href={entry.href}
                className={`${styles.menuItem} rise`}
                style={riseStyle(index + 1)}
                data-menu={entry.id}
              >
                <span className={styles.menuIcon}>
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d={icon} />
                  </svg>
                </span>
                <span className={styles.menuText}>
                  <span className={styles.menuTitle}>{entry.label}</span>
                  <span className={styles.menuNote}>
                    {entry.id === 'programs' && data.recordingTotal > 0
                      ? `予約で録画した番組と残した番組${data.recordingTotal}本`
                      : entry.note}
                  </span>
                </span>
              </Link>
            );
          })}
        </nav>

        <Entry
          title={CONTINUE_TITLE}
          section="continue"
          more={null}
          items={data.continueWatching}
          empty={null}
          drStore={drStore}
        />
        {frequent.length === 0 ? null : (
          <section className={styles.entry} aria-labelledby="entry-frequent">
            <div className={styles.entryHead}>
              <h2 id="entry-frequent" className={styles.entryTitle}>
                {FREQUENT_SERIES_TITLE}
              </h2>
              <span className={styles.entryLinks}>
                <Link href={RECOMMEND_HREF} className={asideLinkClass}>
                  <AsideIcon icon="next" />
                  {SHOW_ALL}
                </Link>
              </span>
            </div>
            <ul className={styles.seriesList} aria-label={FREQUENT_SERIES_TITLE}>
              {frequent.map((row) => (
                <SeriesRow key={row.seriesIds.join('-')} {...row} />
              ))}
            </ul>
          </section>
        )}
        <Entry
          title={RECENT_TITLE}
          section="recent"
          more={
            data.recent.length === 0 ? null : (
              <Link href="/guide" className={asideLinkClass}>
                <AsideIcon icon="next" />
                {RECENT_MORE_LABEL}
              </Link>
            )
          }
          items={data.recent}
          empty={RECENT_EMPTY}
          drStore={drStore}
        />
      </div>
    </AppShell>
  );
}
