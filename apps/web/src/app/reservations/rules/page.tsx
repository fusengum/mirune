/**
 * `/reservations/rules` 毎回予約の画面。条件ごとの規則を1件1枚で並べる。
 *
 * @see docs/design/reservation.md §8.1
 * @module
 */
import type { Metadata } from 'next';
import { AlwaysReserveButton } from '../../../components/AlwaysReserveButton';
import { AppShell } from '../../../components/AppShell';
import { BackBand } from '../../../components/BackBand';
import { Badge } from '../../../components/Badge';
import { EmptyState } from '../../../components/EmptyState';
import { requireViewer } from '../../../lib/current-user';
import { requireSetupDone } from '../../../lib/setup-state';
import { getDb } from '../../../lib/db';
import { formatStart } from '../../../lib/format';
import {
  RULES_EMPTY,
  RULES_LEAD,
  RULES_TITLE,
  ruleFinishedText,
  ruleKindLabel,
  ruleMatchesText,
} from '../../../lib/reservation-messages';
import { listRuleMatches, listRules } from '../../../lib/reservation-rules';
import styles from '../page.module.css';

export const metadata: Metadata = { title: RULES_TITLE };
export const dynamic = 'force-dynamic';

const GAP = '　';
/** 1件の規則で見せる、当たる番組の数の上限 */
const MATCH_PREVIEW = 3;

/** 毎回予約の一覧。1件1枚：条件、当たる番組、「毎回予約をやめる」 */
export default async function ReservationRulesPage() {
  await requireSetupDone();
  await requireViewer('/reservations/rules');
  const db = getDb();
  const now = new Date();
  const rules = await listRules(db);
  const matches = new Map(
    await Promise.all(
      rules.map(async (rule) => [rule.id, await listRuleMatches(db, rule.id, now)] as const),
    ),
  );

  return (
    <AppShell active="reservations" band={<BackBand href="/reservations" label="予約" />}>
      <div className={styles.page}>
        <div className={styles.head}>
          <h1 className={styles.heading}>{RULES_TITLE}</h1>
          <span className={styles.total}>{rules.length}件</span>
        </div>
        <p className={styles.lead}>{RULES_LEAD}</p>
        {rules.length === 0 ? (
          <EmptyState>{RULES_EMPTY}</EmptyState>
        ) : (
          <ul className={styles.list} aria-label={RULES_TITLE}>
            {rules.map((rule) => {
              const upcoming = matches.get(rule.id) ?? [];
              return (
                <li key={rule.id} className={styles.item}>
                  <div className={styles.body}>
                    <p className={styles.meta}>
                      {ruleKindLabel(rule.kind)}
                      {rule.channelName === null || rule.kind === 'keyword'
                        ? ''
                        : `${GAP}${rule.channelName}`}
                    </p>
                    <h2 className={styles.name}>{rule.label}</h2>
                    <div className={styles.badges}>
                      <Badge tone="reserve">{ruleMatchesText(rule.upcomingCount)}</Badge>
                      {rule.finishedCount > 0 ? (
                        <Badge>{ruleFinishedText(rule.finishedCount)}</Badge>
                      ) : null}
                      {rule.keepAfter ? <Badge tone="keep">放送後に残す</Badge> : null}
                    </div>
                    {upcoming.length === 0 ? null : (
                      <p className={styles.result}>
                        {upcoming
                          .slice(0, MATCH_PREVIEW)
                          .map(
                            (m) => `${m.name}（${formatStart(m.startAt)}${GAP}${m.channelName}）`,
                          )
                          .join('、')}
                        {upcoming.length > MATCH_PREVIEW
                          ? `、ほか${upcoming.length - MATCH_PREVIEW}本`
                          : ''}
                      </p>
                    )}
                    <p className={styles.meta}>{formatStart(rule.since)}から</p>
                  </div>
                  <div className={styles.actions}>
                    <AlwaysReserveButton target={{ ruleId: rule.id }} enabled compact />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </AppShell>
  );
}
