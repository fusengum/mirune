/**
 * 録画一覧とホームの番組の1行。通常の表示とイマーシブの表示がある。
 *
 * @see docs/design/split-recordings.md §7.3
 * @see docs/design/immersive-mode.md §3.7
 * @module
 */
import { displayText } from '@mirune/shared/domain';
import { genreTone } from '../lib/guide-status';
import Link from 'next/link';
import { formatDuration, formatExpiry, programMeta, qualityLabel } from '../lib/format';
import { retentionOf } from '../lib/keep-expiry';
import { CM_SKIP_BADGE } from '../lib/cm-skip-messages';
import { broadcastCopyBadge, keptRowStatus } from '../lib/keep-messages';
import { keepButtonProps } from '../lib/keep-ownership';
import { FINISHED_BADGE, progressBarLabel, watchPercent } from '../lib/watch-messages';
import { RECORDING_BADGE, RESERVED_RECORDING_BADGE } from '../lib/reservation-messages';
import { ALWAYS_KEEP_BADGE } from '../lib/series-messages';
import { type RowSummary, summarizeRow } from '../lib/program-row';
import { HEAD_MISSING_LABEL, thumbMarks } from '../lib/thumb-marks';
import type { ProgramListItem } from '../lib/programs';
import { detailHref } from '../lib/immersive-detail';
import { immersiveRowWhen, showsKeepStatus } from '../lib/immersive-list';
import { riseStyle } from '../lib/rise';
import { Badge } from './Badge';
import { ProgramArt } from './immersive/ProgramArt';
import { GenreMark } from './GenreMark';
import { KeepButton } from './KeepButton';
import { KeptBadge } from './KeptBadge';
import styles from './ProgramRow.module.css';
import { Thumbnail } from './Thumbnail';
import { ThumbMarks } from './ThumbMarks';
import { WatchedButton } from './WatchedButton';

/** 日時・局名と、消えるまでの目安、保存した人（スマホでは次の行に出す） */
function Meta({ item, summary, now }: { item: ProgramListItem; summary: RowSummary; now: Date }) {
  // 自分か共通で残している番組は「残す」のボタンの下に状態を出すので、ここでは消えるまでの目安を出さない
  const expiry =
    item.keptMine || item.keptCommon ? null : formatExpiry(summary.expiresAt, item.kept, now);
  return (
    <span className={styles.meta}>
      {programMeta({
        startAt: item.startAt,
        durationMs: summary.durationMs,
        channelName: item.channelName,
      })}
      {expiry === null ? null : <span className={styles.expiry}>{expiry}</span>}
    </span>
  );
}

/** イマーシブの行のバッジ（ジャンルは別に出し、字幕のバッジを出す） */
function Badges({
  item,
  summary,
  drStore,
}: {
  item: ProgramListItem;
  summary: RowSummary;
  /** DR（放送画質）のまま残す間か（DRのバッジを出さない） */
  drStore: boolean;
}) {
  const quality = qualityLabel(summary.quality);
  // DR（放送画質）も残している（進行中を含む）番組の短いバッジ
  const broadcastBadge = item.kept
    ? broadcastCopyBadge(item.broadcastCopy, item.media.length === 0)
    : null;
  return (
    <span className={styles.badges}>
      {item.watch?.finished === true ? <Badge>{FINISHED_BADGE}</Badge> : null}
      <KeptBadge mine={item.keptMine} common={item.keptCommon} />
      {item.alwaysKeep ? <Badge tone="keep">{ALWAYS_KEEP_BADGE}</Badge> : null}
      {item.reserved ? <Badge tone="reserve">{RESERVED_RECORDING_BADGE}</Badge> : null}
      {broadcastBadge === null ? null : <Badge>{broadcastBadge}</Badge>}
      {summary.recording ? (
        <Badge>{RECORDING_BADGE}</Badge>
      ) : drStore ? null : summary.drOnly ? (
        <Badge tone="broadcast">DRのみ</Badge>
      ) : broadcastBadge === null && item.broadcast.length > 0 ? (
        <Badge tone="broadcast">DR</Badge>
      ) : null}
      {quality === null ? null : <Badge>{quality}</Badge>}
      {summary.cmSkip ? <Badge tone="cm">{CM_SKIP_BADGE}</Badge> : null}
      {summary.headMissing ? <Badge>{HEAD_MISSING_LABEL}</Badge> : null}
      {item.hasCaption === true ? <Badge>字幕</Badge> : null}
    </span>
  );
}

/**
 * 録画一覧の1行。録画が途中で分かれた番組も、ふつうの1行（押すと番組の線で再生が始まる。docs/design/split-recordings.md §7.3）。
 */
export function ProgramRow({
  item,
  now,
  maintenanceTime,
  via = 'programs',
  riseIndex = 0,
  immersive = false,
  drStore = false,
}: {
  /** 番組と録画の情報 */
  item: ProgramListItem;
  /** いまの時刻（消えるまでの目安の計算に使う） */
  now: Date;
  /** 自動削除の時刻（HH:MM）。保持期間を過ぎた番組で「残すのをやめる」を押したときの確認に使う */
  maintenanceTime: string;
  /** 再生の記録に残す入口（一覧は'programs'、ホームは'home'） */
  via?: 'programs' | 'home';
  /** 順に現れる動きの番号（一覧の上から数える。10を超えると同時に現れる）。docs/design/immersive-mode.md §2 */
  riseIndex?: number;
  /** イマーシブの行（docs/design/immersive-mode.md §3.7）：サムネイル・番組名・日時・ジャンル・「残す」。サムネイルを押すと番組の詳細 */
  immersive?: boolean;
  /** DR（放送画質）のまま残す間か（DRの印とバッジを出さない。docs/design/dr-store.md §16.5） */
  drStore?: boolean;
}) {
  const summary = summarizeRow(item);
  const { target } = summary;
  if (target === null) return null;
  const rise = { className: 'rise', style: riseStyle(riseIndex) };
  const playHref = `/watch/${target.mediaId}?via=${via}`;
  const retention = retentionOf(item);
  const keptStatus = keptRowStatus({
    drOnly: item.media.length === 0,
    mine: item.keptMine,
    common: item.keptCommon,
    copy: item.broadcastCopy,
    alwaysKeep: item.alwaysKeep,
  });

  if (immersive) {
    const name = displayText(item.name);
    const watch = item.watch;
    return (
      <li className={`${styles.imItem} rise`} style={rise.style}>
        <Link href={detailHref(item.id, 'programs')} className={styles.imMain}>
          <span className={styles.imArt}>
            <ProgramArt
              mediaId={target.mediaId}
              hasThumbnail={target.hasThumbnail}
              size="row"
              tone={genreTone(item.genres)}
              label={name}
            >
              <span className={styles.imChannel}>{displayText(item.channelName)}</span>
              {watch === null || watch.finished ? null : (
                <span className={styles.imProgress} role="img" aria-label={progressBarLabel(watch)}>
                  <span
                    className={styles.imProgressFill}
                    style={{ width: `${watchPercent(watch.ratio)}%` }}
                  />
                </span>
              )}
            </ProgramArt>
          </span>
          <span className={styles.imBody}>
            <span className={styles.imTitle}>{name}</span>
            <span className={styles.imWhen}>
              {immersiveRowWhen(item.channelName, item.startAt)}
            </span>
            <span className={styles.imInfo}>
              <GenreMark genres={item.genres} />
              <span>{formatDuration(summary.durationMs)}</span>
              <Badges item={item} summary={summary} drStore={drStore} />
              {showsKeepStatus(item.broadcastCopy) ? <KeptStatus status={keptStatus} /> : null}
            </span>
          </span>
        </Link>
        <span className={styles.imActions}>
          <KeepButton
            programId={item.id}
            {...keepButtonProps(item)}
            copyState={item.broadcastCopy}
            retention={retention}
            maintenanceTime={maintenanceTime}
            compact
            pill
          />
          <WatchedButton programId={item.id} finished={item.watch?.finished === true} compact />
        </span>
      </li>
    );
  }

  return (
    <li className={`${styles.item} ${rise.className}`} style={rise.style}>
      <Link href={playHref} className={styles.row}>
        <Thumbnail
          mediaId={target.mediaId}
          hasThumbnail={target.hasThumbnail}
          progress={item.watch}
        >
          <ThumbMarks
            {...thumbMarks(item, summary, { drStore })}
            aboveBar={item.watch !== null && !item.watch.finished}
          />
        </Thumbnail>
        <span className={styles.body}>
          <span className={styles.title}>{displayText(item.name)}</span>
          <Meta item={item} summary={summary} now={now} />
          <span className={styles.genres}>
            <GenreMark genres={item.genres} />
            <KeptStatus status={keptStatus} />
          </span>
        </span>
      </Link>
      <span className={styles.action}>
        <KeepButton
          programId={item.id}
          {...keepButtonProps(item)}
          copyState={item.broadcastCopy}
          retention={retention}
          maintenanceTime={maintenanceTime}
          compact
          rowIcon
          subject={displayText(item.name)}
        />
        <WatchedButton
          programId={item.id}
          finished={item.watch?.finished === true}
          compact
          rowIcon
          subject={displayText(item.name)}
        />
      </span>
    </li>
  );
}

/**
 * 残している状態の短い文（`keptRowStatus`）。ボタンの下ではなくバッジの行に置き、行ごとのボタンの位置を揃える。
 * スマホの幅では出さない（状態は行のアイコンのボタンの色で示す）
 */
function KeptStatus({ status }: { status: { text: string; problem: boolean } | null }) {
  if (status === null) return null;
  return (
    <Badge tone={status.problem ? 'plain' : 'keep'} className={styles.keptStatus}>
      {status.text}
    </Badge>
  );
}
