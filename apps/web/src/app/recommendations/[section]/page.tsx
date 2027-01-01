/**
 * `/recommendations/{section}` 「すべてを表示」の画面。おすすめ・よく見るなど、段ごとの一覧。
 *
 * @see docs/design/recommendations.md §9.1
 * @module
 */
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { AppShell } from '../../../components/AppShell';
import { BackBand } from '../../../components/BackBand';
import { KeywordsEditor } from '../../../components/KeywordsEditor';
import { HiddenRecommendations } from '../../../components/HiddenRecommendations';
import { EmptyState } from '../../../components/EmptyState';
import { RecommendRow } from '../../../components/RecommendRow';
import { SelectedProgramDetail } from '../../../components/SelectedProgramDetail';
import { SeriesRow } from '../../../components/SeriesRow';
import recommend from '../../../components/Recommend.module.css';
import { requireViewer } from '../../../lib/current-user';
import { getDb } from '../../../lib/db';
import { getMaintenanceTime, parseProgramId } from '../../../lib/keeps';
import {
  BACK_TO_RECOMMEND,
  FREQUENT_EMPTY_TEXT,
  KEYWORD_ADD_FIRST,
  KEYWORD_EDIT,
  KEYWORD_NONE_TEXT,
  KEYWORD_NO_MATCH_TEXT,
  PICK_EMPTY_TEXT,
  RECOMMEND_HREF,
  RECOMMEND_TITLE,
  parseSection,
  pickAllLead,
} from '../../../lib/recommend-messages';
import { ALL_ROWS, loadRecommendations, sectionTitleOf } from '../../../lib/recommendations';
import { LIKED_EMPTY_TEXT, likedAllLead } from '../../../lib/like-messages';
import { requireSetupDone } from '../../../lib/setup-state';
import styles from '../page.module.css';

export const metadata: Metadata = { title: RECOMMEND_TITLE };
export const dynamic = 'force-dynamic';

/** 「すべてを表示」：段ごとの一覧。行は段と同じ部品で、幅いっぱいに1列。戻る先は上部のバー。`?program=`の番組の詳細をこの上に開く */
export default async function RecommendationsSectionPage({
  params,
  searchParams,
}: {
  /** ルートの`[section]`（段の種類） */
  params: Promise<{ section: string }>;
  /** URLのクエリ。`program`はこの上に詳細を開く番組の番号 */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const section = parseSection((await params).section);
  if (section === null) notFound();
  await requireSetupDone();
  const user = await requireViewer(`/recommendations/${section}`);
  const query = await searchParams;
  const selectedId = parseProgramId(typeof query.program === 'string' ? query.program : '');

  const db = getDb();
  const now = new Date();
  const [data, maintenanceTime] = await Promise.all([
    loadRecommendations(db, user.id, now),
    getMaintenanceTime(db),
  ]);
  const title = sectionTitleOf(data, section);
  if (title === null) notFound();

  const picks = [...(data.hero === null ? [] : [data.hero]), ...data.pick].slice(0, ALL_ROWS);
  const frequent =
    section.startsWith('frequent-') &&
    data.frequent.find((f) => f.major === Number(section.slice('frequent-'.length)));
  // キーワードごとの見出しで区切る（登録の順）
  const groups = data.keyword.keywords.flatMap((k) => {
    const rows = data.keyword.rows.filter((r) => r.keyword === k.keyword);
    return rows.length === 0 ? [] : [{ keyword: k.keyword, rows }];
  });

  return (
    <AppShell active="home" band={<BackBand href={RECOMMEND_HREF} label={BACK_TO_RECOMMEND} />}>
      <div className={styles.page}>
        {/* キーワードの一覧は、ここから登録の面も開ける（個人設定とイマーシブのメニューの入口がここに着くため）。0件のときは下の案内のボタンのみ */}
        {section === 'keywords' && data.keyword.keywords.length > 0 ? (
          <div className={styles.head}>
            <h1 className={styles.heading}>{title}</h1>
            <KeywordsEditor keywords={data.keyword.keywords} label={KEYWORD_EDIT} variant="aside" />
          </div>
        ) : (
          <h1 className={styles.heading}>{title}</h1>
        )}
        {section === 'pick' ? (
          <>
            <p className={styles.lead}>{pickAllLead(ALL_ROWS)}</p>
            {picks.length === 0 ? (
              <EmptyState>{PICK_EMPTY_TEXT}</EmptyState>
            ) : (
              <ul className={recommend.list}>
                {picks.map((row) => (
                  <RecommendRow
                    key={row.item.id}
                    item={row.item}
                    maintenanceTime={maintenanceTime}
                    note={row.reason}
                    kind="pick"
                  />
                ))}
              </ul>
            )}
          </>
        ) : section === 'liked' ? (
          <>
            <p className={styles.lead}>{likedAllLead(ALL_ROWS)}</p>
            {data.liked.length === 0 ? (
              <EmptyState>{LIKED_EMPTY_TEXT}</EmptyState>
            ) : (
              <ul className={recommend.list}>
                {data.liked.map((item) => (
                  <RecommendRow
                    key={item.id}
                    item={item}
                    maintenanceTime={maintenanceTime}
                    note={null}
                    kind="liked"
                  />
                ))}
              </ul>
            )}
          </>
        ) : section === 'keywords' ? (
          data.keyword.keywords.length === 0 ? (
            <EmptyState>
              {KEYWORD_NONE_TEXT}
              <br />
              <KeywordsEditor keywords={[]} label={KEYWORD_ADD_FIRST} variant="button" />
            </EmptyState>
          ) : groups.length === 0 ? (
            <EmptyState>{KEYWORD_NO_MATCH_TEXT}</EmptyState>
          ) : (
            <div className={styles.all}>
              {groups.map((group) => (
                <section key={group.keyword} className={styles.group}>
                  <h2 className={styles.groupTitle}>{group.keyword}</h2>
                  <ul className={recommend.list}>
                    {group.rows.map((row) => (
                      <RecommendRow
                        key={row.item.id}
                        item={row.item}
                        maintenanceTime={maintenanceTime}
                        note={row.note}
                        kind="keyword"
                      />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )
        ) : frequent === false || frequent === undefined || frequent.rows.length === 0 ? (
          <EmptyState>{FREQUENT_EMPTY_TEXT}</EmptyState>
        ) : (
          <ul className={recommend.list}>
            {frequent.rows.map((row) => (
              <SeriesRow key={row.seriesIds.join('-')} {...row} />
            ))}
          </ul>
        )}
        {section === 'pick' ? <HiddenRecommendations hidden={data.hidden} /> : null}
        {selectedId === null ? null : (
          <SelectedProgramDetail programId={selectedId} userId={user.id} now={now} />
        )}
      </div>
    </AppShell>
  );
}
