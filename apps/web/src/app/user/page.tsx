/**
 * `/user` 個人設定の画面。名前・色・PIN、再生と表示を、そのユーザーだけの設定として変更する。標準ユーザーも自分の分を変更できる。
 *
 * @see docs/design/users.md §21
 * @module
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppShell } from '../../components/AppShell';
import { CaptionFontCard } from '../../components/settings/CaptionFontCard';
import { DisplayModeCard } from '../../components/settings/DisplayModeCard';
import { HomeGenresCard } from '../../components/settings/HomeGenresCard';
import { MeForm } from '../../components/settings/MeForm';
import settings from '../../components/settings/Settings.module.css';
import { SelfProfile } from '../../components/viewers/SelfProfile';
import styles from '../../components/viewers/Viewers.module.css';
import { getCaptionFontSettings } from '../../lib/caption-fonts';
import { getAutoSkipCm } from '../../lib/cm-playback';
import { requireViewer } from '../../lib/current-user';
import { getDb } from '../../lib/db';
import { getDisplayMode } from '../../lib/display-mode-server';
import { getHomeGenres, homeGenreChoices } from '../../lib/home-genres';
import { requireSetupDone } from '../../lib/setup-state';
import { getRecommendSettings } from '../../lib/recommend-settings';
import { getSeriesPlaythroughSettings } from '../../lib/series-playthrough-settings';
import { PLAYBACK_SETTINGS_TITLE } from '../../lib/settings-messages';
import {
  USER_ADMIN_LINK_LABEL,
  USER_PAGE_TITLE,
  USER_PROFILE_TITLE,
  USER_RECORDS_LINKS,
  USER_RECORDS_TITLE,
  VIEWERS_COMMON_ITEMS,
  VIEWERS_COMMON_NOTE,
  VIEWERS_COMMON_TITLE,
  VIEWERS_PER_PERSON_ITEMS,
  VIEWERS_PER_PERSON_TITLE,
  VIEWERS_SPLIT_TITLE,
  userPageLead,
} from '../../lib/viewer-messages';
import { loadViewers, toViewerInfo } from '../../lib/viewers';
import { getAutoOpenDataBroadcast, getCaptionsOn } from '../../lib/viewer-prefs';
import { getMySettings } from '../../lib/users';

export const metadata: Metadata = { title: USER_PAGE_TITLE };
export const dynamic = 'force-dynamic';

/**
 * 「個人設定」。そのユーザーだけの設定：名前・色・PIN、再生と表示。
 * 標準ユーザーも自分の分を変更できる（管理者の確認の対象外）。右上のユーザーのメニューと、スマホの下のタブの右端から開く
 */
export default async function UserPage() {
  await requireSetupDone();
  const user = await requireViewer('/user');
  const db = getDb();
  const [
    me,
    mode,
    autoSkipCm,
    captionsOn,
    autoOpenDataBroadcast,
    playthrough,
    recommendSettings,
    captionFont,
    rows,
    homeGenres,
  ] = await Promise.all([
    getMySettings(db, user.id),
    getDisplayMode(),
    getAutoSkipCm(db, user.id),
    getCaptionsOn(db, user.id),
    getAutoOpenDataBroadcast(db, user.id),
    getSeriesPlaythroughSettings(db, user.id),
    getRecommendSettings(db, user.id),
    getCaptionFontSettings(db, user.id),
    loadViewers(),
    getHomeGenres(db, user.id),
  ]);
  const row = rows.find((v) => v.id === user.id);
  if (row === undefined) throw new Error('ユーザーがいない');
  const viewer = toViewerInfo(row);
  return (
    <AppShell active="user">
      <main className={`${settings.main} ${styles.userMain}`}>
        <h1 className={settings.heading}>{USER_PAGE_TITLE}</h1>
        <p className={settings.lead}>{userPageLead(user.displayName)}</p>
        <section className={settings.card} aria-labelledby="user-profile-heading">
          <h2 id="user-profile-heading" className={settings.cardTitle}>
            {USER_PROFILE_TITLE}
          </h2>
          <SelfProfile viewer={viewer} needsPin={viewer.isAdmin && !viewer.hasPin} />
        </section>
        <h2 className={settings.heading}>{PLAYBACK_SETTINGS_TITLE}</h2>
        <MeForm
          defaultResolution={me.defaultResolution}
          preferCompatibility={me.preferCompatibility}
          autoSkipCm={autoSkipCm}
          captionsOn={captionsOn}
          autoOpenDataBroadcast={autoOpenDataBroadcast}
          autoNextEpisode={playthrough.autoNext}
          skipWatchedEpisodes={playthrough.skipWatched}
          hideRoutine={recommendSettings.hideRoutine}
        />
        <CaptionFontCard installed={captionFont.installed} selected={captionFont.selected} />
        <DisplayModeCard mode={mode} />
        <HomeGenresCard choices={homeGenreChoices()} saved={homeGenres} />
        <section className={settings.card} aria-labelledby="user-records-heading">
          <h2 id="user-records-heading" className={settings.cardTitle}>
            {USER_RECORDS_TITLE}
          </h2>
          <div className={styles.linkList}>
            {USER_RECORDS_LINKS.map((link) => (
              <Link key={link.href} href={link.href}>
                {link.label}
              </Link>
            ))}
          </div>
        </section>
        <section className={settings.card} aria-labelledby="user-split-heading">
          <h2 id="user-split-heading" className={settings.cardTitle}>
            {VIEWERS_SPLIT_TITLE}
          </h2>
          <div className={styles.two}>
            <div>
              <b>{VIEWERS_PER_PERSON_TITLE}</b>
              <ul>
                {VIEWERS_PER_PERSON_ITEMS.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
            <div>
              <b>{VIEWERS_COMMON_TITLE}</b>
              <ul>
                {VIEWERS_COMMON_ITEMS.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          </div>
          <p className={settings.cardNote}>{VIEWERS_COMMON_NOTE}</p>
          {viewer.isAdmin ? (
            <div className={styles.linkList}>
              <Link href="/settings/users">{USER_ADMIN_LINK_LABEL}</Link>
            </div>
          ) : null}
        </section>
      </main>
    </AppShell>
  );
}
