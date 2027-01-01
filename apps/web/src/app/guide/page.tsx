/**
 * `/guide` 番組表の画面。日付・放送の種類・局の範囲を選んで、局ごとの列に番組を並べる。
 *
 * @see docs/design/guide.md §10.4
 * @module
 */
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppShell } from '../../components/AppShell';
import { EmptyState } from '../../components/EmptyState';
import { GuideChannelFilter, GuideWidthFilter } from '../../components/GuideChannelFilter';
import { GuideDateNav } from '../../components/GuideDateNav';
import { GlideBackground } from '../../components/Glide';
import { GuideDetail } from '../../components/GuideDetail';
import { GuideGenreLegend } from '../../components/GuideGenreLegend';
import { GuideGrid } from '../../components/GuideGrid';
import { GuideScroller } from '../../components/GuideScroller';
import { GuideViewOptions } from '../../components/GuideViewOptions';
import { requireViewer } from '../../lib/current-user';
import { requireSetupDone } from '../../lib/setup-state';
import { getDb } from '../../lib/db';
import { getDisplayMode } from '../../lib/display-mode-server';
import { GuideNowButton } from '../../components/immersive/GuideNowButton';
import { ImmersiveGuideBand } from '../../components/immersive/ImmersiveGuideBand';
import {
  type GuideView,
  defaultGuideView,
  guideBounds,
  guideChannelTypes,
  getProgramInfo,
  guideViewLabels,
  listGuideChannels,
  listGuideDay,
  parseGuideView,
} from '../../lib/guide';
import { getProgramCmMark } from '../../lib/cm-marks';
import { cmDetectRunningOf } from '../../lib/signals';
import { type GuideScope, guideTypeOffReasons } from '../../lib/guide-scope';
import { getGuideView } from '../../lib/viewer-prefs';
import { decideProgramState } from '../../lib/guide-status';
import {
  type GuideDay,
  broadcastDayOf,
  dayEnd,
  dayStart,
  formatDayTab,
  guideRange,
  listDays,
  parseGuideDay,
  resolveGuideDay,
} from '../../lib/guide-time';
import { buildGuideColumns, guideHref } from '../../lib/guide-view';
import { getMaintenanceTime, parseProgramId } from '../../lib/keeps';
import { getProgramReservationView } from '../../lib/reservations';
import { getEnv } from '../../lib/env';
import { getProgramGapNote } from '../../lib/program-timeline';
import { getProgramBackupNote } from '../../lib/export-status';
import { getProgramSeriesCard } from '../../lib/series';
import { getProgramWatch } from '../../lib/watch-states';
import styles from './page.module.css';

export const metadata: Metadata = { title: '番組表' };
export const dynamic = 'force-dynamic';

type SearchParams = Record<string, string | string[] | undefined>;

/** 番組表のページ。指定の日・種別に表示できないときは、表示できる日・種別に直して描く */
export default async function GuidePage({
  searchParams,
}: {
  /** URLのクエリ。表示する日`day`・種別`type`、詳細を開く番組`program` */
  searchParams: Promise<SearchParams>;
}) {
  await requireSetupDone();
  const user = await requireViewer('/guide');

  const query = await searchParams;
  const db = getDb();
  const { scope, width } = await getGuideView(db, user.id);
  // イマーシブは、セルを押すと番組の詳細（/programs/<番号>）へ移る。表の上に詳細のカードは出さない
  const immersive = (await getDisplayMode()) === 'immersive';
  const now = new Date();
  const today = broadcastDayOf(now);

  // 指定された日と種別のまま表示できるのがふつうなので、局・日の範囲の問い合わせと同時に1日分も取っておく。
  // 範囲の外や、その種別の局がなくて表示を直すときだけ、取り直す
  const wantedDay = parseGuideDay(query.day) ?? today;
  const wantedType = parseGuideView(query.type) ?? defaultGuideView(scope);
  // 過去の日は、全録している局だけを出す（番組の行を残すのは全録の局だけ）
  const scopeOf = (d: GuideDay): GuideScope => (d < today ? 'timeshift' : scope);
  const wantedScope = scopeOf(wantedDay);
  const [wantedChannels, bounds, wantedPrograms] = await Promise.all([
    listGuideChannels(db, wantedScope),
    guideBounds(db),
    listGuideDay(
      db,
      {
        type: wantedType,
        from: dayStart(wantedDay),
        to: dayEnd(wantedDay),
        scope: wantedScope,
      },
      user.id,
    ),
  ]);

  const range = guideRange({ now, ...bounds });
  const day = resolveGuideDay(parseGuideDay(query.day), range, today);
  const dayScope = scopeOf(day);
  const allChannels =
    dayScope === wantedScope ? wantedChannels : await listGuideChannels(db, dayScope);
  const availableTypes = guideChannelTypes.filter((t) => allChannels.some((c) => c.type === t));
  // 「全種類」はどちらの範囲でも選べる（すべての局は局が多く重いので、既定は地デジのまま）
  const views: readonly GuideView[] =
    availableTypes.length > 0 ? ['all', ...availableTypes] : availableTypes;
  const type: GuideView = views.includes(wantedType) ? wantedType : (views[0] ?? wantedType);
  const programs =
    day === wantedDay && type === wantedType
      ? wantedPrograms
      : await listGuideDay(
          db,
          { type, from: dayStart(day), to: dayEnd(day), scope: dayScope },
          user.id,
        );

  const columns = buildGuideColumns({ channels: allChannels, programs, type, day, now });
  const selectedId = immersive
    ? null
    : parseProgramId(typeof query.program === 'string' ? query.program : '');
  const selected = programs.find((p) => p.id === selectedId) ?? null;
  const selectedState =
    selected === null
      ? null
      : decideProgramState({ media: selected.media, startAt: selected.startAt, now });
  const [
    selectedInfo,
    selectedSeries,
    maintenanceTime,
    selectedWatch,
    selectedCm,
    selectedReservation,
    selectedGapNote,
    selectedBackupNote,
  ] = await Promise.all([
    selected === null ? null : getProgramInfo(db, selected.id),
    selected === null ? null : getProgramSeriesCard(db, selected.id, user.id),
    getMaintenanceTime(db),
    selected === null ? null : getProgramWatch(db, user.id, selected),
    selected === null ? null : getProgramCmMark(db, selected.id, cmDetectRunningOf),
    selected === null
      ? null
      : getProgramReservationView(db, selected.id, now, getEnv().MIRUNE_ARCHIVE_ROOT),
    selected === null ? null : getProgramGapNote(db, selected),
    selected === null ? null : getProgramBackupNote(db, selected.id),
  ]);
  const selectedChannel = allChannels.find((c) => c.id === selected?.channelId)?.name ?? '';

  const days = listDays(range).map((d) => ({
    day: d,
    label: formatDayTab(d, today),
    href: guideHref({ day: d, type, scope }),
    current: d === day,
  }));

  return (
    <AppShell active="guide" width="full">
      <div className={styles.page} data-guide-width={width}>
        <div className={styles.head}>
          <h1 className={styles.heading}>番組表</h1>
          <GuideDateNav days={days} />
          {immersive && day === today ? <GuideNowButton day={day} /> : null}
          <div className={styles.types}>
            <nav className={styles.chips} aria-label="放送の種類">
              {(['all', ...guideChannelTypes] as const).map((t) =>
                views.includes(t) ? (
                  <Link
                    key={t}
                    href={guideHref({ day, type: t, scope })}
                    prefetch={false}
                    scroll={false}
                    className={styles.chip}
                    {...(t === type ? { 'aria-current': 'true' as const } : {})}
                  >
                    {t === type ? <GlideBackground name="guide-type-glide" /> : null}
                    {guideViewLabels[t]}
                  </Link>
                ) : t === 'all' ? null : (
                  // 押せない種別には、理由を添える（マウスを載せたときと読み上げ）
                  <span
                    key={t}
                    className={`${styles.chip} ${styles.chipOff}`}
                    aria-disabled="true"
                    title={guideTypeOffReasons[dayScope]}
                  >
                    {guideViewLabels[t]}
                    <span className="visually-hidden">（{guideTypeOffReasons[dayScope]}）</span>
                  </span>
                ),
              )}
            </nav>
          </div>
          {/*
            局の範囲とジャンルの色。PCは種別のラベルの右とその下の段、スマホは題の段の「…」から開くシート
          */}
          <GuideViewOptions
            filter={<GuideChannelFilter scope={scope} />}
            width={<GuideWidthFilter width={width} />}
            legend={<GuideGenreLegend />}
          />
        </div>

        {immersive ? null : (
          <div className={styles.detailSlot}>
            <GuideDetail
              program={selected}
              channelName={selectedChannel}
              state={selectedState}
              info={selectedInfo}
              seriesCard={selectedSeries}
              watch={selectedWatch}
              cm={selectedCm}
              gapNote={selectedGapNote}
              backupNote={selectedBackupNote}
              reservation={selectedReservation}
              maintenanceTime={maintenanceTime}
            />
          </div>
        )}

        {columns.length === 0 ? (
          <EmptyState>
            {day < today
              ? 'この日に全録していた局はありません。'
              : dayScope === 'timeshift'
                ? '全録している局がありません。「すべての局」に切り替えると、登録されている局が表示されます。'
                : '登録されている局がありません。'}
          </EmptyState>
        ) : (
          <GuideScroller key={`${day}-${type}`} day={day} immersive={immersive}>
            <GuideGrid
              columns={columns}
              day={day}
              type={type}
              scope={scope}
              selectedId={selected?.id ?? null}
              immersive={immersive}
            />
          </GuideScroller>
        )}
        {immersive ? <ImmersiveGuideBand /> : null}
      </div>
    </AppShell>
  );
}
