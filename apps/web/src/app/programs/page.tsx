/**
 * `/programs` 録画一覧の画面。録画した番組を、条件で絞り込んで並べる。
 *
 * @module
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppShell } from '../../components/AppShell';
import { AsideIcon, asideLinkClass } from '../../components/AsideLink';
import { EmptyState } from '../../components/EmptyState';
import { LinkSelect } from '../../components/LinkSelect';
import { Pager } from '../../components/Pager';
import { ProgramFacetNav } from '../../components/ProgramFacetNav';
import { ProgramFilterBar } from '../../components/ProgramFilterBar';
import { ProgramRow } from '../../components/ProgramRow';
import { ThumbMarkLegend } from '../../components/ThumbMarks';
import { requireViewer } from '../../lib/current-user';
import { requireSetupDone } from '../../lib/setup-state';
import { getDb } from '../../lib/db';
import { loadStoreMode } from '../../lib/store-mode';
import { getDisplayMode } from '../../lib/display-mode-server';
import { PROGRAM_LIST_EMPTY, PROGRAM_LIST_INTRO } from '../../lib/program-list-messages';
import { getMaintenanceTime } from '../../lib/keeps';
import {
  hasConditions,
  parseProgramFilter,
  programSortLabels,
  programSorts,
  programsHref,
} from '../../lib/program-filter';
import { conditionNames, listProgramPage, programFacets } from '../../lib/programs';
import { ALWAYS_KEEP_LIST_TITLE } from '../../lib/series-messages';
import styles from './page.module.css';

export const metadata: Metadata = { title: '録画一覧' };
export const dynamic = 'force-dynamic';

/** 録画一覧のページ。絞り込みの条件はURLのクエリで受ける */
export default async function ProgramsPage({
  searchParams,
}: {
  /** URLのクエリ。絞り込みの条件と表示するページ */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSetupDone();
  const user = await requireViewer('/programs');

  const query = await searchParams;
  const filter = parseProgramFilter(query);
  const db = getDb();
  const [facets, result, names, maintenanceTime, mode, storeMode] = await Promise.all([
    programFacets(db, filter, user.id),
    listProgramPage(db, filter, user.id),
    conditionNames(db, filter),
    getMaintenanceTime(db),
    getDisplayMode(),
    loadStoreMode(db),
  ]);
  const now = new Date();
  const drStore = storeMode === 'dr';
  const immersive = mode === 'immersive';

  return (
    <AppShell active="programs">
      <div className={styles.layout}>
        <div className={styles.facets}>
          <ProgramFacetNav filter={filter} facets={facets} />
        </div>
        <main className={styles.main}>
          <div className={styles.head}>
            <h1 className={styles.heading}>録画一覧</h1>
            <span className={styles.total}>番組{result.total}本</span>
            <LinkSelect
              className={styles.sort}
              label="並び順"
              value={filter.sort}
              options={programSorts.map((sort) => ({
                value: sort,
                label: programSortLabels[sort],
                href: programsHref(filter, { sort }),
              }))}
            />
            <span className={styles.spacer} />
            <Link href="/series" className={`${styles.seriesLink} ${asideLinkClass}`}>
              <AsideIcon icon="keep" />
              {ALWAYS_KEEP_LIST_TITLE}
            </Link>
            {/* サムネイルのバッジの凡例。スマホはアイコンのみ */}
            <ThumbMarkLegend drStore={drStore} />
            {/* 何の一覧か */}
            <p className={styles.intro}>{PROGRAM_LIST_INTRO}</p>
          </div>
          {/* スマホは、題の段・分類のラベル・この一文の順に並べる。題の段の中の一文とリンクは出さない */}
          <div className={styles.introNarrow}>
            <p>{PROGRAM_LIST_INTRO}</p>
            <Link href="/series" className={asideLinkClass}>
              <AsideIcon icon="keep" />
              {ALWAYS_KEEP_LIST_TITLE}
            </Link>
          </div>
          <div className={styles.bar}>
            <ProgramFilterBar filter={filter} names={names} />
          </div>
          {result.items.length === 0 ? (
            <div className={styles.listSlot}>
              <EmptyState>
                {hasConditions(filter)
                  ? 'この条件に該当する、再生できる番組がありません。条件を解除すると、ほかの番組が表示されます。'
                  : PROGRAM_LIST_EMPTY}
              </EmptyState>
            </div>
          ) : (
            // keyは絞り込みの条件ごと：分類を変えたとき・ページを移ったときに行が作り直され、順に現れる。
            // 同じ条件のままの再描画（残す・視聴済みの操作のあとの読み直し）では作り直さない（motion.md §5）
            <ul key={programsHref(filter, {})} className={styles.list} aria-label="番組">
              {result.items.map((item, index) => (
                <ProgramRow
                  key={item.id}
                  riseIndex={index}
                  immersive={immersive}
                  item={item}
                  now={now}
                  maintenanceTime={maintenanceTime}
                  drStore={drStore}
                />
              ))}
            </ul>
          )}
          <div className={styles.pager}>
            <Pager
              page={result.page}
              pageCount={result.pageCount}
              hrefFor={(page) => programsHref(filter, { page })}
            />
          </div>
        </main>
      </div>
    </AppShell>
  );
}
