/**
 * `/series` 「毎回残す」のシリーズの一覧の画面。自分が「毎回残す」を付けたシリーズの確認と解除。
 *
 * @module
 */
import type { Metadata } from 'next';
import { AlwaysKeepButton } from '../../components/AlwaysKeepButton';
import { AppShell } from '../../components/AppShell';
import { BackBand } from '../../components/BackBand';
import { EmptyState } from '../../components/EmptyState';
import { LinkButton } from '../../components/LinkButton';
import { requireViewer } from '../../lib/current-user';
import { requireSetupDone } from '../../lib/setup-state';
import { getDb } from '../../lib/db';
import { defaultProgramFilter, programsHref } from '../../lib/program-filter';
import { listAlwaysKeepSeries } from '../../lib/series';
import {
  ALWAYS_KEEP_LIST_EMPTY,
  ALWAYS_KEEP_LIST_LEAD,
  ALWAYS_KEEP_LIST_TITLE,
  SERIES_RESUME,
  playableCountText,
} from '../../lib/series-messages';
import styles from './page.module.css';

/** 項目のあいだの全角の空白 */
const GAP = '\u3000';

export const metadata: Metadata = { title: ALWAYS_KEEP_LIST_TITLE };
export const dynamic = 'force-dynamic';

/** 自分が「毎回残す」を付けているシリーズの一覧と、解除 */
export default async function SeriesPage() {
  await requireSetupDone();
  const user = await requireViewer('/series');

  const entries = await listAlwaysKeepSeries(getDb(), user.id);

  return (
    <AppShell active="programs" band={<BackBand href="/programs" label="録画一覧" />}>
      <div className={styles.page}>
        <h1 className={styles.heading}>{ALWAYS_KEEP_LIST_TITLE}</h1>
        <p className={styles.lead}>{ALWAYS_KEEP_LIST_LEAD}</p>
        {entries.length === 0 ? (
          <EmptyState>{ALWAYS_KEEP_LIST_EMPTY}</EmptyState>
        ) : (
          <ul className={styles.list} aria-label="毎回残すシリーズ">
            {entries.map((entry) => (
              <li key={entry.seriesId} className={styles.item}>
                <div className={styles.body}>
                  <h2 className={styles.name}>{entry.name}</h2>
                  <p className={styles.meta}>
                    {entry.channelName}
                    {entry.slotText === null ? '' : `${GAP}${entry.slotText}`}
                    {entry.basisText === '' ? '' : `${GAP}${entry.basisText}`}
                  </p>
                  <p className={styles.meta}>
                    {playableCountText(entry.playableCount)}
                    {GAP}残している番組{entry.keptCount}本
                  </p>
                </div>
                <div className={styles.actions}>
                  {entry.playableCount > 0 ? (
                    <LinkButton href={`/series/${entry.seriesId}/play`} variant="primary" plain>
                      {SERIES_RESUME}
                    </LinkButton>
                  ) : null}
                  <LinkButton
                    href={programsHref(defaultProgramFilter({ seriesId: entry.seriesId }))}
                  >
                    番組を表示
                  </LinkButton>
                  <AlwaysKeepButton target={{ seriesId: entry.seriesId }} enabled />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </AppShell>
  );
}
