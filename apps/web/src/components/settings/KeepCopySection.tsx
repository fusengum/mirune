/**
 * 「処理の状況」の、残した番組のDR（放送画質）の区画。
 *
 * 番組の終わりに保存先へDR（放送画質）をコピーしている番組と、コピー待ちの数を表示する。
 *
 * @see docs/design/settings.md §12.4
 * @module
 */

import type { KeepCopyStatus } from '../../lib/keep-copy-status';
import { percentText } from '../../lib/convert-status-messages';
import { programMeta } from '../../lib/format';
import {
  KEEP_COPY_EMPTY,
  KEEP_COPY_NOTE,
  KEEP_COPY_STAGE,
  KEEP_COPY_TITLE,
  keepCopyPendingText,
} from '../../lib/processing-status-messages';
import styles from './Settings.module.css';
import local from './ProcessingStatus.module.css';

/** 「処理の状況」の、残した番組のDR（放送画質）の区画を表示する（{@link ProcessingStatusView}の中で使う） */
export function KeepCopySection({
  status,
  note = KEEP_COPY_NOTE,
}: {
  /** コピー中の番組と、コピー待ちの数 */
  status: KeepCopyStatus;
  /** 区画の説明。既定は変換して残す間の文（DR（放送画質）のまま残す間は、変換済みに触れない文を渡す） */
  note?: string;
}) {
  const pending = keepCopyPendingText(status.pendingCount, status.copying.length);
  return (
    <>
      <p className={styles.cardNote}>{note}</p>
      <section className={local.block} aria-labelledby="keep-copy-heading">
        <h3 id="keep-copy-heading" className={local.blockTitle}>
          {KEEP_COPY_TITLE}
        </h3>
        {status.copying.length === 0 ? (
          <p className={styles.muted}>{KEEP_COPY_EMPTY}</p>
        ) : (
          <ul className={styles.list}>
            {status.copying.map((item) => (
              <li key={item.programId} className={local.item}>
                <div className={local.itemHead}>
                  <span className={local.name}>{item.programName}</span>
                  <span className={local.meta}>
                    {programMeta({
                      startAt: item.startAt,
                      durationMs: item.durationMs,
                      channelName: item.channelName,
                    })}
                  </span>
                </div>
                <div className={local.progressRow}>
                  <div
                    className={local.track}
                    role="progressbar"
                    aria-label={`${item.programName}のDR（放送画質）を残す進み具合`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    {...(item.percent === null ? {} : { 'aria-valuenow': item.percent })}
                  >
                    <div
                      className={
                        item.percent === null ? `${local.fill} ${local.fillUnknown}` : local.fill
                      }
                      style={{ width: `${item.percent ?? 100}%` }}
                    />
                  </div>
                  <span className={local.percent}>
                    {item.percent === null ? '—' : percentText(item.percent)}
                  </span>
                </div>
                <div className={local.detail}>
                  <span>{KEEP_COPY_STAGE}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
        {pending === null ? null : <p className={local.more}>{pending}</p>}
      </section>
    </>
  );
}
