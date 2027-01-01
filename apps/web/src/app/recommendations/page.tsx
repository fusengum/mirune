/**
 * `/recommendations` おすすめ・よく見る番組の画面。
 *
 * @see docs/design/recommendations.md §9.1
 * @module
 */
import type { Metadata } from 'next';
import { AppShell } from '../../components/AppShell';
import { HiddenRecommendations } from '../../components/HiddenRecommendations';
import { EmptyState } from '../../components/EmptyState';
import { KeywordsEditor } from '../../components/KeywordsEditor';
import { COLUMN_ICON, RecommendColumn } from '../../components/RecommendColumn';
import { RecommendHero } from '../../components/RecommendHero';
import { RecommendRow } from '../../components/RecommendRow';
import { SelectedProgramDetail } from '../../components/SelectedProgramDetail';
import { SeriesRow } from '../../components/SeriesRow';
import { requireViewer } from '../../lib/current-user';
import { getDb } from '../../lib/db';
import { FREQUENT_SERIES_TITLE } from '../../lib/home-messages';
import { getMaintenanceTime, parseProgramId } from '../../lib/keeps';
import {
  FEW_RECORDS_NOTE,
  FREQUENT_EMPTY_TEXT,
  KEYWORD_ADD_FIRST,
  KEYWORD_EDIT,
  KEYWORD_NONE_TEXT,
  KEYWORD_NO_MATCH_TEXT,
  KEYWORD_TITLE,
  NO_PLAYABLE_TEXT,
  PICK_EMPTY_TEXT,
  PICK_TITLE,
  RECOMMEND_TITLE,
} from '../../lib/recommend-messages';
import {
  FREQUENT_ROWS,
  KEYWORD_ROWS,
  LIKED_ROWS,
  PICK_ROWS,
  loadRecommendations,
  recordShown,
} from '../../lib/recommendations';
import { LIKED_EMPTY_TEXT, LIKED_TITLE } from '../../lib/like-messages';
import { requireSetupDone } from '../../lib/setup-state';
import recommend from '../../components/Recommend.module.css';
import styles from './page.module.css';

export const metadata: Metadata = { title: RECOMMEND_TITLE };
export const dynamic = 'force-dynamic';

/**
 * おすすめ・よく見る番組。
 * 上に大きな1本（おすすめの1位）、下に4つの段：おすすめ（2位から）、よく見る（よく見るジャンルの上位2つ）、
 * キーワードに一致。幅に合わせて4列〜2列、スマホは縦に積む。行の「…」の「番組の詳細」は`?program=`でこの画面の上に開く。
 */
export default async function RecommendationsPage({
  searchParams,
}: {
  /** URLのクエリ。`program`はこの上に詳細を開く番組の番号 */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireSetupDone();
  const user = await requireViewer('/recommendations');
  const query = await searchParams;
  const selectedId = parseProgramId(typeof query.program === 'string' ? query.program : '');

  const db = getDb();
  const now = new Date();
  const [data, maintenanceTime] = await Promise.all([
    loadRecommendations(db, user.id, now),
    getMaintenanceTime(db),
  ]);
  const { keyword } = data;
  // 実際に並べた番組を残す（出ても開かれない番組を下げる材料。記録の失敗で画面を出せなくしない）
  if (!data.noPlayable) await recordShown(db, user.id, now, data).catch(() => undefined);

  return (
    <AppShell active="home">
      <div className={styles.page}>
        <h1 className={styles.heading}>
          <span>{RECOMMEND_TITLE}</span>
        </h1>
        {data.noPlayable ? (
          <EmptyState>{NO_PLAYABLE_TEXT}</EmptyState>
        ) : (
          <>
            {data.hero === null ? null : (
              <RecommendHero
                item={data.hero.item}
                reason={data.hero.reason}
                now={now}
                maintenanceTime={maintenanceTime}
              />
            )}
            <div className={recommend.grid}>
              <RecommendColumn
                title={PICK_TITLE}
                tone="pick"
                iconPath={COLUMN_ICON.pick}
                allHref={data.pick.length > 0 ? '/recommendations/pick' : null}
                note={
                  data.fewRecords ? (
                    <p className={styles.hint}>{FEW_RECORDS_NOTE}</p>
                  ) : data.pick.length === 0 && data.hero === null ? (
                    <p className={styles.hint}>{PICK_EMPTY_TEXT}</p>
                  ) : undefined
                }
              >
                {data.pick.length === 0
                  ? undefined
                  : data.pick
                      .slice(0, PICK_ROWS)
                      .map((row) => (
                        <RecommendRow
                          key={row.item.id}
                          item={row.item}
                          maintenanceTime={maintenanceTime}
                          note={row.reason}
                          kind="pick"
                        />
                      ))}
              </RecommendColumn>
              {data.frequent.length === 0 ? (
                <RecommendColumn
                  title={FREQUENT_SERIES_TITLE}
                  tone="none"
                  iconPath={COLUMN_ICON.genre}
                  allHref={null}
                  note={<p className={styles.hint}>{FREQUENT_EMPTY_TEXT}</p>}
                />
              ) : null}
              {data.frequent.map((section) => (
                <RecommendColumn
                  key={section.major}
                  title={section.title}
                  tone={section.tone}
                  iconPath={COLUMN_ICON.genre}
                  allHref={
                    section.rows.length > 0 ? `/recommendations/frequent-${section.major}` : null
                  }
                  note={
                    section.rows.length === 0 ? (
                      <p className={styles.hint}>{FREQUENT_EMPTY_TEXT}</p>
                    ) : undefined
                  }
                >
                  {section.rows.length === 0
                    ? undefined
                    : section.rows
                        .slice(0, FREQUENT_ROWS)
                        .map((row) => <SeriesRow key={row.seriesIds.join('-')} {...row} />)}
                </RecommendColumn>
              ))}
              <RecommendColumn
                title={KEYWORD_TITLE}
                tone="keyword"
                iconPath={COLUMN_ICON.keyword}
                allHref={keyword.rows.length > 0 ? '/recommendations/keywords' : null}
                bandLeft={
                  <KeywordsEditor keywords={keyword.keywords} label={KEYWORD_EDIT} variant="link" />
                }
                note={
                  keyword.keywords.length === 0 ? (
                    <p className={styles.hint}>
                      {KEYWORD_NONE_TEXT}
                      <br />
                      <KeywordsEditor
                        keywords={keyword.keywords}
                        label={KEYWORD_ADD_FIRST}
                        variant="button"
                      />
                    </p>
                  ) : keyword.rows.length === 0 ? (
                    <p className={styles.hint}>{KEYWORD_NO_MATCH_TEXT}</p>
                  ) : undefined
                }
              >
                {keyword.rows.length === 0
                  ? undefined
                  : keyword.rows
                      .slice(0, KEYWORD_ROWS)
                      .map((row) => (
                        <RecommendRow
                          key={row.item.id}
                          item={row.item}
                          maintenanceTime={maintenanceTime}
                          note={row.note}
                          kind="keyword"
                        />
                      ))}
              </RecommendColumn>
              <RecommendColumn
                title={LIKED_TITLE}
                tone="liked"
                iconPath={COLUMN_ICON.liked}
                allHref={data.liked.length > 0 ? '/recommendations/liked' : null}
                note={
                  data.liked.length === 0 ? (
                    <p className={styles.hint}>{LIKED_EMPTY_TEXT}</p>
                  ) : undefined
                }
              >
                {data.liked.length === 0
                  ? undefined
                  : data.liked
                      .slice(0, LIKED_ROWS)
                      .map((item) => (
                        <RecommendRow
                          key={item.id}
                          item={item}
                          maintenanceTime={maintenanceTime}
                          note={null}
                          kind="liked"
                        />
                      ))}
              </RecommendColumn>
            </div>
          </>
        )}
        <HiddenRecommendations hidden={data.hidden} />
        {selectedId === null ? null : (
          <SelectedProgramDetail programId={selectedId} userId={user.id} now={now} />
        )}
      </div>
    </AppShell>
  );
}
