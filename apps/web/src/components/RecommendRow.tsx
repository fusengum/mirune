/**
 * おすすめの画面の段の1行（おすすめ・キーワードに一致・スキした番組）。
 *
 * @module
 */
import { displayText } from '@mirune/shared/domain';
import { keepButtonProps } from '../lib/keep-ownership';
import Link from 'next/link';
import { formatDuration, formatMonthDay, formatStart } from '../lib/format';
import { retentionOf } from '../lib/keep-expiry';
import type { ProgramListItem } from '../lib/programs';
import { summarizeRow } from '../lib/program-row';
import { KeepButton } from './KeepButton';
import { LikeButton } from './LikeButton';
import { RowMenu } from './RowMenu';
import styles from './Recommend.module.css';

/**
 * おすすめの段・「キーワードに一致」・「スキした番組」の段の行。題と、局・日時（局名と日時は別のまとまりで、
 * 狭い列では折り返す）、その下に理由か一致の説明。右に「残す」「スキ」（スマホはアイコンのみ）と「…」。押すと再生する。
 * `note`は、おすすめでは理由の1行、キーワードでは「「ラーメン」字幕3回」。後者は日付を月日のみにする。
 * 「スキした番組」は、再生できなくなった番組も外せるように、題のみ（リンクなし）と「スキ」で出す
 */
export function RecommendRow({
  item,
  maintenanceTime,
  note,
  kind,
}: {
  /** 番組と録画の情報 */
  item: ProgramListItem;
  /** 自動削除の時刻（HH:MM）。「残す」の確認に使う */
  maintenanceTime: string;
  /** 理由か一致の説明。なければnull */
  note: string | null;
  /** 段の種類（おすすめ・キーワードに一致・スキした番組） */
  kind: 'pick' | 'keyword' | 'liked';
}) {
  const { target, durationMs } = summarizeRow(item);
  if (target === null && kind !== 'liked') return null;
  const main = (
    <>
      <span className={styles.rowTitle}>{displayText(item.name)}</span>
      <span className={styles.rowMeta}>
        {kind === 'keyword' && note !== null ? <span>{note}</span> : null}
        <span>{displayText(item.channelName)}</span>
        <span>
          {kind === 'keyword'
            ? formatMonthDay(item.startAt)
            : `${formatStart(item.startAt)}〜（${formatDuration(durationMs)}）`}
        </span>
      </span>
      {kind === 'pick' && note !== null ? <span className={styles.rowWhy}>{note}</span> : null}
    </>
  );
  return (
    <li className={styles.row} {...(kind === 'pick' ? { 'data-pick': '' } : {})}>
      {target === null ? (
        <span className={styles.rowMain}>{main}</span>
      ) : (
        <Link
          // スキした番組の段は、おすすめ（見せた記録）から開いた再生に数えない
          href={`/watch/${target.mediaId}${kind === 'liked' ? '' : '?via=recommend'}`}
          className={styles.rowMain}
        >
          {main}
        </Link>
      )}
      <span className={styles.rowActions}>
        {target === null ? null : (
          <KeepButton
            programId={item.id}
            {...keepButtonProps(item)}
            copyState={item.broadcastCopy}
            retention={retentionOf(item)}
            maintenanceTime={maintenanceTime}
            compact
            rowIcon
          />
        )}
        <LikeButton programId={item.id} liked={item.liked} compact rowIcon />
        {target === null ? null : (
          <RowMenu
            programId={item.id}
            alwaysKeep={item.seriesId === null ? null : item.alwaysKeep}
            detail
            hide={kind === 'pick'}
          />
        )}
      </span>
    </li>
  );
}
