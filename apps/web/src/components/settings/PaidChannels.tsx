/**
 * カードリーダーの欄の「見られる有料の局」。
 *
 * @see docs/design/paid-channels-remote-card.md §2.7
 * @module
 */

'use client';

import {
  PAID_LIST_TOGGLE,
  PAID_NONE_FOUND,
  PAID_NOT_CHECKED,
  PAID_NO_CARD,
  PAID_STATE_LABELS,
  PAID_TABLE_HEADS,
  PAID_TITLE,
  UNWATCHABLE_LABEL,
  UNWATCHABLE_MARK,
  paidCountParts,
  paidUnreadText,
} from '../../lib/channel-access-messages';
import type { PaidChannelsView, PaidType } from '../../lib/paid-channels';
import type { CardReaderState } from '../../lib/setup-plan';
import type { ChannelAccessSummary } from '../../lib/signals';
import { ChannelAccessCheck } from './ChannelAccessCheck';
import styles from './Settings.module.css';

const TYPES: readonly PaidType[] = ['BS', 'CS'];

/** 見られない局に付けるマーク */
function Mark() {
  return (
    <span
      className={styles.unwatchable}
      role="img"
      aria-label={UNWATCHABLE_LABEL}
      title={UNWATCHABLE_LABEL}
    >
      {UNWATCHABLE_MARK}
    </span>
  );
}

/**
 * カードリーダーの欄の「見られる有料の局」の要約と一覧を表示する。BS・CSの局がなければ出さない。
 * カードが入っていないときは、確認できないことのみを出す。
 */
export function PaidChannels({
  view,
  cardState,
  accessSummary,
}: {
  /** 有料の局の一覧と数 */
  view: PaidChannelsView;
  /** カードリーダーの状態。取得できていないときはnull */
  cardState: CardReaderState | null;
  /** 契約の確認の結果。まだ確認していないときはnull */
  accessSummary: ChannelAccessSummary | null;
}) {
  if (!view.hasBsCs) return null;
  const noCard = cardState === 'no_card' || cardState === 'no_reader';
  const checked = view.rows.some((r) => r.state !== 'unknown');
  const unread = TYPES.filter((t) => view.unread[t] > 0);
  return (
    <div className={styles.paidSection}>
      <h3 className={styles.paidTitle}>{PAID_TITLE}</h3>
      {noCard ? (
        <p className={styles.muted}>{PAID_NO_CARD}</p>
      ) : (
        <>
          {view.rows.length === 0 && unread.length === 0 ? (
            <p className={styles.muted}>{PAID_NONE_FOUND}</p>
          ) : !checked ? (
            <p className={styles.muted}>{PAID_NOT_CHECKED}</p>
          ) : (
            <>
              {TYPES.filter((t) => view.rows.some((r) => r.type === t)).map((t) => {
                const parts = paidCountParts(view.counts[t]);
                return (
                  <dl key={t} className={styles.kv}>
                    <dt>{t}</dt>
                    <dd>
                      {parts.ok}
                      <Mark /> {parts.none}
                      {parts.unknown}
                    </dd>
                  </dl>
                );
              })}
              <details className={styles.paidDetails}>
                <summary>{PAID_LIST_TOGGLE}</summary>
                <div className={styles.tableWrap}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>{PAID_TABLE_HEADS.type}</th>
                        <th>{PAID_TABLE_HEADS.name}</th>
                        <th>{PAID_TABLE_HEADS.state}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {view.rows.map((r) => (
                        <tr key={r.id}>
                          <td>{r.type}</td>
                          <td>{r.name}</td>
                          <td
                            className={
                              r.state === 'ok'
                                ? styles.ok
                                : r.state === 'unknown'
                                  ? styles.muted
                                  : undefined
                            }
                          >
                            {r.state === 'none' ? (
                              <>
                                <Mark /> {PAID_STATE_LABELS.none}
                              </>
                            ) : (
                              PAID_STATE_LABELS[r.state]
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </>
          )}
          {unread.map((t) => (
            <p key={t} className={styles.muted}>
              {paidUnreadText(t, view.unread[t])}
            </p>
          ))}
          <ChannelAccessCheck initial={accessSummary} />
        </>
      )}
    </div>
  );
}
