/**
 * `/settings/caption-search` 字幕検索。管理者だけが開ける設定の画面。
 *
 * @see docs/design/caption-search.md §2.6
 * @module
 */
import type { Metadata } from 'next';
import { CaptionGenresForm } from '../../../components/settings/caption-search/CaptionGenresForm';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import { CAPTION_SEARCH_LEAD, CAPTION_SEARCH_TITLE } from '../../../lib/caption-search-messages';
import { getDb } from '../../../lib/db';
import { loadCaptionGenres } from '../../../lib/settings-caption-genres';
import { cmGenreChoices } from '../../../lib/settings-cm-genres';
import { requireSetupDone } from '../../../lib/setup-state';

export const metadata: Metadata = { title: CAPTION_SEARCH_TITLE };
export const dynamic = 'force-dynamic';

/** 字幕検索の設定。字幕を取り出す番組のジャンル */
export default async function CaptionSearchSettingsPage() {
  await requireSetupDone();
  const { genres } = await loadCaptionGenres(getDb());
  return (
    <SettingsShell active="caption-search" title={CAPTION_SEARCH_TITLE} lead={CAPTION_SEARCH_LEAD}>
      <CaptionGenresForm choices={cmGenreChoices()} saved={genres} />
    </SettingsShell>
  );
}
