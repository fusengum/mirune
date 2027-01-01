/**
 * `/reservations` 予約の画面。これからの予約と、最近録れなかった予約の一覧、チューナーごとの表。
 *
 * @see docs/design/reservation.md §8.1
 * @see docs/design/reservation.md §15.2
 * @module
 */
import { displayText, jstDateKey } from '@mirune/shared/domain';
import type { Metadata } from 'next';
import Link from 'next/link';
import { AppShell } from '../../components/AppShell';
import { AsideIcon, asideLinkClass } from '../../components/AsideLink';
import { Badge } from '../../components/Badge';
import { EmptyState } from '../../components/EmptyState';
import { GuideDateNav } from '../../components/GuideDateNav';
import { GuideScroller } from '../../components/GuideScroller';
import { LinkButton } from '../../components/LinkButton';
import { ReservationTunerGrid } from '../../components/ReservationTunerGrid';
import { ReserveButton } from '../../components/ReserveButton';
import { SelectedProgramDetail } from '../../components/SelectedProgramDetail';
import { requireViewer } from '../../lib/current-user';
import { requireSetupDone } from '../../lib/setup-state';
import { getDb } from '../../lib/db';
import { formatClock, formatStart } from '../../lib/format';
import { parseProgramId } from '../../lib/keeps';
import {
  type GuideDay,
  broadcastDayOf,
  formatDayTab,
  listDays,
  parseGuideDay,
  resolveGuideDay,
} from '../../lib/guide-time';
import { KEPT_BADGE } from '../../lib/keep-messages';
import { formatDayLabel } from '../../lib/program-filter';
import {
  ALWAYS_RESERVE_BADGE,
  CONFLICT_NOTE,
  RESERVATIONS_LEAD,
  RULES_TITLE,
  RESERVATIONS_RESERVED_LINK,
  RESERVATIONS_RESULTS_EMPTY,
  RESERVATIONS_RESULTS_HEADING,
  RESERVATIONS_TITLE,
  RESERVATIONS_UPCOMING_EMPTY,
  RESERVATIONS_UPCOMING_HEADING,
  RESERVATIONS_VIEW_LABEL,
  RESERVATIONS_VIEW_LIST,
  RESERVATIONS_VIEW_TUNERS,
  TUNER_SCHEDULE_EMPTY,
  TUNER_SCHEDULE_NOTE,
  TUNER_SCHEDULE_NO_TUNER,
  TUNER_VIEW_LINK,
  conflictSummaryText,
  reservationModeLabel,
  reservationResultText,
  reservationStatusLabel,
  tunerTimeshiftNote,
} from '../../lib/reservation-messages';
import {
  getTunerSchedule,
  reservationsHref,
  tunerScheduleDays,
} from '../../lib/reservation-tuners';
import { type ReservationListItem, listReservations } from '../../lib/reservations';
import styles from './page.module.css';

export const metadata: Metadata = { title: RESERVATIONS_TITLE };
export const dynamic = 'force-dynamic';

/** 項目のあいだの全角の空白 */
const GAP = '\u3000';

/**
 * 予約を日付（JST）ごとにまとめる。
 *
 * @param items 開始時刻の順の予約
 * @returns 日付のキー（`YYYY-MM-DD`）と、その日の予約の組
 */
function groupByDay(
  items: readonly ReservationListItem[],
): { day: string; items: ReservationListItem[] }[] {
  const groups = new Map<string, ReservationListItem[]>();
  for (const item of items) {
    const key = jstDateKey(item.startAt);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.entries()].map(([day, list]) => ({ day, items: list }));
}

/** これからの予約の1行：日時・局・番組名・種類のバッジ・状態のバッジ・「取り消す」。録画中は「再生する」（始めから再生できる） */
function UpcomingRow({ item }: { item: ReservationListItem }) {
  const status = reservationStatusLabel(item);
  return (
    <li className={styles.item}>
      <div className={styles.body}>
        <p className={styles.meta}>
          {formatClock(item.startAt)}〜{formatClock(item.endAt)}
          {GAP}
          {displayText(item.channelName)}
        </p>
        <h3 className={styles.name}>
          <Link
            href={reservationsHref('list', undefined, item.programId)}
            scroll={false}
            className={styles.nameLink}
          >
            {displayText(item.programName)}
          </Link>
        </h3>
        <div className={styles.badges}>
          <Badge tone={item.conflict ? 'danger' : 'reserve'}>{status}</Badge>
          <Badge>{reservationModeLabel(item.mode)}</Badge>
          {item.fromRule ? <Badge>{ALWAYS_RESERVE_BADGE}</Badge> : null}
        </div>
        {item.conflict ? <p className={styles.result}>{CONFLICT_NOTE}</p> : null}
      </div>
      <div className={styles.actions}>
        {item.status === 'recording' && item.watchMediaId !== null ? (
          <LinkButton
            href={`/watch/${item.watchMediaId}?via=reservations`}
            variant="primary"
            compact
          >
            再生する
          </LinkButton>
        ) : null}
        <ReserveButton
          programId={item.programId}
          reservation={{ id: item.id, status: item.status }}
          canReserve={false}
          compact
          subject={displayText(item.programName)}
        />
      </div>
    </li>
  );
}

/** 録れなかった予約の1行：日時・局・番組名・結果の文・「再生する」 */
function ResultRow({ item }: { item: ReservationListItem }) {
  const hasMedia = item.watchMediaId !== null;
  return (
    <li className={styles.item}>
      <div className={styles.body}>
        <p className={styles.meta}>
          {formatStart(item.startAt)}〜{formatClock(item.endAt)}
          {GAP}
          {displayText(item.channelName)}
        </p>
        <h3 className={styles.name}>{displayText(item.programName)}</h3>
        <div className={styles.badges}>
          <Badge tone={item.status === 'failed' ? 'danger' : 'plain'}>
            {reservationStatusLabel(item)}
          </Badge>
          <Badge>{reservationModeLabel(item.mode)}</Badge>
          {item.kept ? <Badge tone="keep">{KEPT_BADGE}</Badge> : null}
        </div>
        <p className={styles.result}>
          {reservationResultText({
            status: item.status,
            failedReason: item.failedReason,
            recordedMs: item.recordedMs,
            programDurationMs: item.programDurationMs,
            isPartial: item.isPartial,
            hasMedia,
            gapMs: item.gapMs,
          })}
        </p>
      </div>
      {item.watchMediaId === null ? null : (
        <div className={styles.actions}>
          <LinkButton
            href={`/watch/${item.watchMediaId}?via=reservations`}
            variant="primary"
            compact
          >
            再生する
          </LinkButton>
        </div>
      )}
    </li>
  );
}

type SearchParams = Record<string, string | string[] | undefined>;

/** 「一覧／チューナーごと」の切り替え */
function ViewSwitch({ view }: { view: 'list' | 'tuners' }) {
  return (
    <nav className={styles.views} aria-label={RESERVATIONS_VIEW_LABEL}>
      {(['list', 'tuners'] as const).map((value) => (
        <Link
          key={value}
          href={reservationsHref(value)}
          prefetch={false}
          className={styles.view}
          {...(value === view ? { 'aria-current': 'page' as const } : {})}
        >
          {value === 'list' ? RESERVATIONS_VIEW_LIST : RESERVATIONS_VIEW_TUNERS}
        </Link>
      ))}
    </nav>
  );
}

/** チューナーごとの表（その日）。予約・視聴用チューナーがなければ案内のみ */
async function TunerView({ requestedDay, now }: { requestedDay: GuideDay | null; now: Date }) {
  const db = getDb();
  const today = broadcastDayOf(now);
  const range = await tunerScheduleDays(db, today);
  const day = resolveGuideDay(requestedDay, range, today);
  const schedule = await getTunerSchedule(db, day);
  const days = listDays(range).map((d) => ({
    day: d,
    label: formatDayTab(d, today),
    href: reservationsHref('tuners', d),
    current: d === day,
  }));
  if (schedule.columns.length === 0) return <EmptyState>{TUNER_SCHEDULE_NO_TUNER}</EmptyState>;
  const empty = schedule.columns.every((c) => c.items.length === 0) && schedule.missed.length === 0;
  return (
    <section className={styles.tuners} aria-label={RESERVATIONS_VIEW_TUNERS}>
      <div className={styles.tunerDays}>
        <GuideDateNav days={days} />
      </div>
      <p className={styles.tunerNote}>
        {TUNER_SCHEDULE_NOTE}
        {schedule.timeshiftCount > 0 ? tunerTimeshiftNote(schedule.timeshiftCount) : ''}
        {empty ? TUNER_SCHEDULE_EMPTY : ''}
      </p>
      <div className={styles.tunerFrame}>
        <GuideScroller key={day} day={day}>
          <ReservationTunerGrid schedule={schedule} day={day} />
        </GuideScroller>
      </div>
    </section>
  );
}

/** 予約の一覧：これからの予約（日付ごと）と、最近7日に録れなかった予約 */
export default async function ReservationsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  await requireSetupDone();
  const user = await requireViewer('/reservations');
  const query = await searchParams;
  const view = query.view === 'tuners' ? 'tuners' : 'list';
  const selectedId = parseProgramId(typeof query.program === 'string' ? query.program : '');
  const now = new Date();
  const { upcoming, results } = await listReservations(getDb(), now, user.id);
  const days = groupByDay(upcoming);
  const conflicted = upcoming.filter((item) => item.conflict);

  return (
    <AppShell active="reservations">
      <div className={styles.page}>
        <div className={styles.head}>
          <h1 className={styles.heading}>{RESERVATIONS_TITLE}</h1>
          <span className={styles.total}>これからの予約{upcoming.length}本</span>
          <span className={styles.spacer} />
          <Link href="/reservations/rules" className={`${styles.link} ${asideLinkClass}`}>
            <AsideIcon icon="next" />
            {RULES_TITLE}
          </Link>
          <Link href="/programs?reserved=1" className={`${styles.link} ${asideLinkClass}`}>
            <AsideIcon icon="next" />
            {RESERVATIONS_RESERVED_LINK}
          </Link>
        </div>
        <p className={styles.lead}>{RESERVATIONS_LEAD}</p>
        <ViewSwitch view={view} />

        {view === 'tuners' ? <TunerView requestedDay={parseGuideDay(query.day)} now={now} /> : null}
        {view === 'list' && conflicted[0] !== undefined ? (
          <p className={styles.conflictNote} role="note">
            {conflictSummaryText(conflicted.length)}
            <Link
              href={reservationsHref('tuners', broadcastDayOf(conflicted[0].startAt))}
              className={styles.conflictLink}
            >
              {TUNER_VIEW_LINK}
            </Link>
          </p>
        ) : null}

        {view === 'tuners' ? null : (
          <>
            <section className={styles.section} aria-labelledby="upcoming">
              <h2 id="upcoming" className={styles.sectionHeading}>
                {RESERVATIONS_UPCOMING_HEADING}
              </h2>
              {days.length === 0 ? (
                <EmptyState>{RESERVATIONS_UPCOMING_EMPTY}</EmptyState>
              ) : (
                days.map((group) => (
                  <div key={group.day} className={styles.day}>
                    <h3 className={styles.dayHeading}>{formatDayLabel(group.day)}</h3>
                    <ul className={styles.list} aria-label={`${formatDayLabel(group.day)}の予約`}>
                      {group.items.map((item) => (
                        <UpcomingRow key={item.id} item={item} />
                      ))}
                    </ul>
                  </div>
                ))
              )}
            </section>

            <section className={styles.section} aria-labelledby="results">
              <h2 id="results" className={styles.sectionHeading}>
                {RESERVATIONS_RESULTS_HEADING}
              </h2>
              {results.length === 0 ? (
                <EmptyState>{RESERVATIONS_RESULTS_EMPTY}</EmptyState>
              ) : (
                <ul className={styles.list} aria-label={RESERVATIONS_RESULTS_HEADING}>
                  {results.map((item) => (
                    <ResultRow key={item.id} item={item} />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}

        {selectedId === null ? null : (
          <SelectedProgramDetail programId={selectedId} userId={user.id} now={now} />
        )}
      </div>
    </AppShell>
  );
}
