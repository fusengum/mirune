/**
 * 番組表で選んだ番組の詳細（カード）。
 *
 * @see docs/design/reservation.md §8.1
 * @module
 */

import { describeProgramInfo, displayText } from '@mirune/shared/domain';
import type { ProgramCmMark } from '../lib/cm-marks';
import { CM_DETECTING_NOTE, CM_SKIP_BADGE, CM_WAITING_NOTE } from '../lib/cm-skip-messages';
import Link from 'next/link';
import { formatClock, formatStart } from '../lib/format';
import { broadcastDayOf } from '../lib/guide-time';
import { reservationsHref } from '../lib/reservation-tuners';
import type { ProgramSeriesCard } from '../lib/series';
import type { GuideProgram, StoredProgramInfo } from '../lib/guide';
import {
  hasReservedRecording,
  keepRetentionOf,
  playActionOf,
  statusLabel,
  statusNote,
  statusTone,
  type ProgramState,
} from '../lib/guide-status';
import { canDeleteByHand } from '../lib/delete-reserved-messages';
import { downloadOptionsOfGuide, hasDownloadOptions } from '../lib/download-options';
import {
  OVERLAP_LINK,
  RESERVE_CONFLICT_BADGE,
  RESERVED_RECORDING_BADGE,
  RESERVED_RECORDING_NOTE,
  alwaysReserveStateNote,
  reservationBadge,
  reservationNote,
} from '../lib/reservation-messages';
import type { ProgramReservationView } from '../lib/reservations';
import type { WatchProgress } from '../lib/watch-resume';
import { keepButtonProps } from '../lib/keep-ownership';
import { KeptBadge, KeptOthersNote } from './KeptBadge';
import { Badge } from './Badge';
import styles from './GuideDetail.module.css';
import { GuideDetailBackdrop, GuideDetailClose } from './GuideDetailClose';
import { DeleteReservedButton } from './DeleteReservedButton';
import { DownloadButton } from './DownloadButton';
import { KeepButton } from './KeepButton';
import { KeepCopyNote } from './KeepCopyNote';
import { LikeButton } from './LikeButton';
import { LinkButton } from './LinkButton';
import { DetailMoreInfo } from './DetailMoreInfo';
import { ProgramInfo } from './ProgramInfo';
import { ReserveButton } from './ReserveButton';
import { ReserveWarning } from './ReserveWarning';
import { SeriesActions } from './SeriesActions';
import { SeriesNote } from './SeriesNote';
import { WatchedButton } from './WatchedButton';

const GAP = '　';

/** 有効な予約のバッジの文言（予約・チューナー不足・登録待ち・録画中）。録画中は番組の状態のバッジと重なるので出さない。
 *
 * @param reservation 番組の予約の状態。読んでいなければnull
 * @returns バッジの文言。出さないときはnull
 */
function reservationBadgeOf(reservation: ProgramReservationView | null): string | null {
  if (reservation?.card === null || reservation === null) return null;
  const badge = reservationBadge(reservation.card);
  return badge === '録画中' ? null : badge;
}

/**
 * 選んでいる番組の詳細。PCは画面の中央に浮かせたカード、スマホは画面の下の枠。
 * 番組名、時刻、説明、放送の番組情報（ジャンル、シリーズ、映像、音声、字幕、詳しい内容）、状態、再生、保存、予約。
 * 番組情報は縦に長くなるので、中身はスクロールで読める（再生と保存のボタンは下に残す）。
 * 番組を選んだときだけ出し、閉じるボタンかEscで閉じる。PCはカードの外を押しても閉じる。
 */
export function GuideDetail({
  program,
  channelName,
  state,
  info,
  seriesCard,
  watch = null,
  cm = null,
  gapNote = null,
  backupNote = null,
  reservation = null,
  maintenanceTime,
}: {
  /** 選んでいる番組。選んでいなければnull（案内の文を出す） */
  program: GuideProgram | null;
  /** 放送局の名前 */
  channelName: string;
  /** 番組の録画・変換の状態。`program`がnullのときはnull */
  state: ProgramState | null;
  /** 選んだ番組の放送の番組情報。読めなかったらnull */
  info: StoredProgramInfo | null;
  /** 選んだ番組のシリーズと「毎回残す」の状態。シリーズを持たない番組はnull */
  seriesCard?: ProgramSeriesCard | null;
  /** 選んだ番組の、自分の続きから再生の状態。見ていない番組はnull */
  watch?: WatchProgress | null;
  /**
   * 選んだ番組のCMの状態（cm-marks.ts）。スキップできればバッジ「CMスキップ」、調べている途中・順番待ちなら短い案内。
   * ロゴのない局・対象外の番組はnull（何も出さない）
   */
  cm?: ProgramCmMark | null;
  /** 録画がない区間の文（録画が途中で分かれた番組）。なければnull */
  gapNote?: string | null;
  /** 録画のバックアップの1行（バックアップ済み・待ち・失敗）。バックアップ先がない・対象でなければnull */
  backupNote?: string | null;
  /** 選んだ番組の予約の状態と、予約できるか。読まなかったらnull（ボタンを出さない） */
  reservation?: ProgramReservationView | null;
  /** 自動削除の時刻（HH:MM）。保持期間を過ぎた番組で「残すのをやめる」を押したときの確認に使う */
  maintenanceTime: string;
}) {
  if (program === null || state === null) {
    return (
      <section className={`${styles.detail} ${styles.empty}`} aria-label="選択している番組">
        <p className={styles.hint}>番組を選択すると、ここに詳細が表示されます。</p>
      </section>
    );
  }

  const play = playActionOf(state);
  const note = statusNote(state);
  const description = displayText(program.description?.trim() ?? '');
  const download = downloadOptionsOfGuide({
    convertedMediaId: state.status.kind === 'converted' ? state.status.mediaId : null,
    broadcastMediaId: state.broadcastMediaId,
    media: program.media,
  });
  const reserveBadge = reservationBadgeOf(reservation);
  const reserveNote = reservation?.card == null ? null : reservationNote(reservation.card);
  const recordedByReservation = hasReservedRecording(program.media);
  const canDelete = canDeleteByHand(program.media, reservation?.card?.status === 'recording');
  const activeReservation =
    reservation?.card != null && reservationBadge(reservation.card) !== null
      ? { id: reservation.card.id, status: reservation.card.status }
      : null;

  return (
    <>
      <GuideDetailBackdrop />
      <section className={styles.detail} role="dialog" aria-label="選択している番組">
        <span className={styles.handle} aria-hidden="true" />
        <GuideDetailClose />
        <div className={styles.main}>
          <div className={styles.titleRow}>
            <KeptBadge mine={program.keptMine} common={program.keptCommon} />
            {reserveBadge === null ? null : (
              <Badge tone={reserveBadge === RESERVE_CONFLICT_BADGE ? 'danger' : 'reserve'}>
                {reserveBadge}
              </Badge>
            )}
            {recordedByReservation && reserveBadge === null ? (
              <Badge tone="reserve">{RESERVED_RECORDING_BADGE}</Badge>
            ) : null}
            <Badge tone={statusTone(state.status.kind)}>{statusLabel(state.status)}</Badge>
            {cm === 'ready' ? <Badge tone="cm">{CM_SKIP_BADGE}</Badge> : null}
            <h2 className={styles.title}>{displayText(program.name)}</h2>
          </div>
          <p className={styles.meta}>
            {displayText(channelName)}
            {GAP}
            {formatStart(program.startAt)}〜{formatClock(program.endAt)}
          </p>
          {description === '' ? null : <p className={styles.description}>{description}</p>}
          {info === null ? null : <ProgramInfo info={info} part="facts" />}
          {/* 番組内容・出演者などの長い文は閉じて始める（イマーシブの詳細と同じ） */}
          {info === null || describeProgramInfo(info).sections.length === 0 ? null : (
            <DetailMoreInfo>
              <ProgramInfo info={info} part="sections" />
            </DetailMoreInfo>
          )}
          {seriesCard == null ? null : <SeriesNote card={seriesCard} className={styles.note} />}
          {seriesCard != null && reservation?.seriesRuleId != null ? (
            <p className={styles.note}>{alwaysReserveStateNote(seriesCard.name)}</p>
          ) : null}
          {reserveNote === null ? null : (
            <p className={styles.note}>
              {reserveNote}
              {/* 録画できない見込みの予約は、重なっている予約を予約の画面のチューナーごとで見られる */}
              {activeReservation !== null && reservation?.card?.conflict === true ? (
                <>
                  {' '}
                  <Link href={reservationsHref('tuners', broadcastDayOf(program.startAt))}>
                    {OVERLAP_LINK}
                  </Link>
                </>
              ) : null}
            </p>
          )}
          {recordedByReservation ? <p className={styles.note}>{RESERVED_RECORDING_NOTE}</p> : null}
          {note === null ? null : <p className={styles.note}>{note}</p>}
          {gapNote === null ? null : <p className={styles.note}>{gapNote}</p>}
          {backupNote === null ? null : <p className={styles.note}>{backupNote}</p>}
          {cm === 'detecting' || cm === 'waiting' ? (
            <p className={styles.note}>
              {cm === 'detecting' ? CM_DETECTING_NOTE : CM_WAITING_NOTE}
            </p>
          ) : null}
          <KeptOthersNote names={program.keptOthers} className={styles.note} />
          {program.kept ? (
            <KeepCopyNote
              programId={program.id}
              state={program.broadcastCopy}
              percent={program.broadcastCopyPercent}
              drOnly={
                !program.media.some(
                  (m) => m.kind === 'converted' && m.status === 'ready' && !m.deleted,
                )
              }
              className={styles.note}
            />
          ) : null}
          {hasDownloadOptions(download) ? (
            <div className={styles.download}>
              <DownloadButton options={download} />
            </div>
          ) : null}
        </div>
        {reservation === null || activeReservation !== null ? null : (
          <ReserveWarning
            conflicts={reservation.conflicts}
            day={broadcastDayOf(program.startAt)}
            className={styles.reserveWarn}
          />
        )}
        <div className={styles.actions}>
          {play.kind === 'watch' ? (
            <LinkButton href={`/watch/${play.mediaId}?from=guide`} variant="primary">
              再生する
            </LinkButton>
          ) : null}
          {reservation === null ? null : (
            <ReserveButton
              programId={program.id}
              reservation={activeReservation}
              canReserve={reservation.canReserve}
              prechecked={reservation.conflicts !== null}
              blocked={reservation.blocked}
            />
          )}
          {state.canKeep || program.kept ? (
            <KeepButton
              programId={program.id}
              {...keepButtonProps(program)}
              copyState={program.broadcastCopy}
              retention={keepRetentionOf(program.media)}
              maintenanceTime={maintenanceTime}
            />
          ) : null}
          <LikeButton programId={program.id} liked={program.liked === true} />
          {state.canKeep ? (
            <WatchedButton programId={program.id} finished={watch?.finished === true} />
          ) : null}
          {seriesCard == null ? null : (
            <SeriesActions
              programId={program.id}
              card={seriesCard}
              alwaysReserve={
                reservation?.mode === 'tuner' ? { ruleId: reservation.seriesRuleId } : null
              }
            />
          )}
          {canDelete ? (
            <DeleteReservedButton
              programId={program.id}
              kept={program.kept}
              after={{ kind: 'close-detail' }}
            />
          ) : null}
        </div>
      </section>
    </>
  );
}
