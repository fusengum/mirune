/**
 * `/settings/cm-skip` CMスキップ。管理者だけが開ける設定の画面。
 *
 * @see docs/design/cm-detection.md §4.10
 * @see docs/design/cm-detection.md §4.15
 * @module
 */
import type { Metadata } from 'next';
import { CmGenresForm } from '../../../components/settings/cm-skip/CmGenresForm';
import { CmSkipChannelList } from '../../../components/settings/cm-skip/CmSkipChannelList';
import { SettingsShell } from '../../../components/settings/SettingsShell';
import shared from '../../../components/settings/Settings.module.css';
import { listCmSkipChannels } from '../../../lib/cm-skip';
import {
  CM_SKIP_LEAD,
  CM_SKIP_TITLE,
  activatedNotice,
  stoppedNotice,
} from '../../../lib/cm-skip-messages';
import { getDb } from '../../../lib/db';
import { cmGenreChoices, loadCmGenres } from '../../../lib/settings-cm-genres';
import { requireSetupDone } from '../../../lib/setup-state';

export const metadata: Metadata = { title: CM_SKIP_TITLE };
export const dynamic = 'force-dynamic';

const parseId = (raw: string | string[] | undefined): number | null =>
  typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : null;

/**
 * CMスキップ。全録する局ごとの透かしロゴのデータの状態。
 */
export default async function CmSkipPage({
  searchParams,
}: {
  /** URLのクエリ。ロゴを有効にした局`activated`・止めた局`stopped`のID（結果の案内に使用する） */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSetupDone();
  const db = getDb();
  const [channels, genres] = await Promise.all([listCmSkipChannels(db), loadCmGenres(db)]);
  const query = await searchParams;
  const activated = channels.find((c) => c.channelId === parseId(query.activated));
  const stopped = channels.find((c) => c.channelId === parseId(query.stopped));
  return (
    <SettingsShell active="cm-skip" title={CM_SKIP_TITLE} lead={CM_SKIP_LEAD}>
      {activated === undefined ? null : (
        <p className={shared.notice} data-tone="ok" role="status">
          {activatedNotice(activated.name)}
        </p>
      )}
      {stopped === undefined ? null : (
        <p className={shared.notice} role="status">
          {stoppedNotice(stopped.name)}
        </p>
      )}
      <CmSkipChannelList channels={channels} />
      <CmGenresForm
        choices={cmGenreChoices()}
        saved={genres.genres}
        commonGenres={genres.commonGenres}
      />
    </SettingsShell>
  );
}
