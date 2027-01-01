/**
 * おすすめの画面の上の大きな1本。ホームと「おすすめ」の画面で使用する。
 *
 * @see docs/design/recommendations.md §9.1
 * @module
 */
import { displayText } from '@mirune/shared/domain';
import { keepButtonProps } from '../lib/keep-ownership';
import Link from 'next/link';
import { GAP } from '../lib/recommend-messages';
import { formatExpiry, programMeta } from '../lib/format';
import { retentionOf } from '../lib/keep-expiry';
import type { ProgramListItem } from '../lib/programs';
import { summarizeRow } from '../lib/program-row';
import { KeepButton } from './KeepButton';
import { LikeButton } from './LikeButton';
import { LinkButton } from './LinkButton';
import { RowMenu } from './RowMenu';
import { Thumbnail } from './Thumbnail';
import styles from './Recommend.module.css';

/**
 * 上の大きな1本（おすすめの1位。docs/design/recommendations.md §9.1の4）。サムネイル、題、局・日時と消えるまでの目安、
 * 番組の説明、選んだ理由、ボタン「再生する」「残す」「…」。
 */
export function RecommendHero({
  item,
  reason,
  now,
  maintenanceTime,
}: {
  /** 番組と録画の情報 */
  item: ProgramListItem;
  /** 選んだ理由の文 */
  reason: string;
  /** いまの時刻（消えるまでの目安の計算に使う） */
  now: Date;
  /** 自動削除の時刻（HH:MM）。「残す」の確認に使う */
  maintenanceTime: string;
}) {
  const summary = summarizeRow(item);
  const { target } = summary;
  if (target === null) return null;
  const href = `/watch/${target.mediaId}?via=recommend`;
  const expiry = formatExpiry(summary.expiresAt, item.kept, now);
  const description = item.description?.trim() ?? '';
  return (
    <section className={styles.hero} aria-label="今日のおすすめ">
      <Link href={href} className={styles.heroThumb} aria-label={`${displayText(item.name)}を再生`}>
        <Thumbnail mediaId={target.mediaId} hasThumbnail={target.hasThumbnail} size="open" />
      </Link>
      <div className={styles.heroBody}>
        <h2 className={styles.heroTitle}>
          <Link href={href}>{displayText(item.name)}</Link>
        </h2>
        <span>
          {programMeta({
            startAt: item.startAt,
            durationMs: summary.durationMs,
            channelName: item.channelName,
          })}
          {expiry === null ? '' : `${GAP}${expiry}`}
        </span>
        {description === '' ? null : <p className={styles.heroDesc}>{displayText(description)}</p>}
        <span className={styles.rowWhy}>{reason}</span>
      </div>
      <div className={styles.heroActions}>
        <LinkButton href={href} variant="primary" compact>
          再生する
        </LinkButton>
        <KeepButton
          programId={item.id}
          {...keepButtonProps(item)}
          copyState={item.broadcastCopy}
          retention={retentionOf(item)}
          maintenanceTime={maintenanceTime}
          compact
        />
        <LikeButton programId={item.id} liked={item.liked} compact />
        <RowMenu
          programId={item.id}
          alwaysKeep={item.seriesId === null ? null : item.alwaysKeep}
          detail
          hide
        />
      </div>
    </section>
  );
}
