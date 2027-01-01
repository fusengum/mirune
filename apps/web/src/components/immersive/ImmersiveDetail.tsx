/**
 * イマーシブの番組の詳細の中身（`ImmersiveDetail`）。
 *
 * 番組の詳細の画面（`/programs/{id}`）の、イマーシブの表示で使う。操作は通常の表示の番組の詳細と同じ部品を並べる。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @module
 */

import { describeProgramInfo, displayText } from '@mirune/shared/domain';
import { PlayNow } from '../PlayNow';
import Link from 'next/link';
import { CM_DETECTING_NOTE, CM_SKIP_BADGE, CM_WAITING_NOTE } from '../../lib/cm-skip-messages';
import { canDeleteByHand } from '../../lib/delete-reserved-messages';
import { downloadOptionsOfGuide, hasDownloadOptions } from '../../lib/download-options';
import { formatClock, formatStart } from '../../lib/format';
import { broadcastDayOf } from '../../lib/guide-time';
import {
  hasReservedRecording,
  keepRetentionOf,
  playActionOf,
  statusLabel,
  statusNote,
  statusTone,
  genreTone,
} from '../../lib/guide-status';
import {
  type DetailNav,
  type DetailVia,
  detailWatchHref,
  seriesEpisodeHref,
} from '../../lib/immersive-detail';
import { keepButtonProps } from '../../lib/keep-ownership';
import type { ProgramDetailData } from '../../lib/program-detail';
import { summarizeRow } from '../../lib/program-row';
import { HEAD_MISSING_LABEL } from '../../lib/thumb-marks';
import {
  RESERVE_CONFLICT_BADGE,
  RESERVED_RECORDING_BADGE,
  RESERVED_RECORDING_NOTE,
  OVERLAP_LINK,
  alwaysReserveStateNote,
  reservationBadge,
  reservationNote,
} from '../../lib/reservation-messages';
import { reservationsHref } from '../../lib/reservation-tuners';
import { resumeLabel } from '../../lib/watch-messages';
import { Badge } from '../Badge';
import { DeleteReservedButton } from '../DeleteReservedButton';
import { DownloadButton } from '../DownloadButton';
import { GenreMark } from '../GenreMark';
import { KeepButton } from '../KeepButton';
import { KeepCopyNote } from '../KeepCopyNote';
import { KeptBadge, KeptOthersNote } from '../KeptBadge';
import { LikeButton } from '../LikeButton';
import { LinkButton } from '../LinkButton';
import { PopIn } from '../PopIn';
import { ProgramInfo } from '../ProgramInfo';
import { DetailMoreInfo } from '../DetailMoreInfo';
import { ReserveButton } from '../ReserveButton';
import { ReserveWarning } from '../ReserveWarning';
import { SeriesActions } from '../SeriesActions';
import { SeriesNote } from '../SeriesNote';
import { WatchedButton } from '../WatchedButton';
import { DetailMore, RoundLink } from './DetailRound';
import styles from './ImmersiveDetail.module.css';
import { ProgramArt } from './ProgramArt';

/**
 * イマーシブの番組の詳細の中身。
 * 上に大きな絵（その下側に番組名と操作を重ねる。スマホは絵の下）、下に局・日時・ジャンル・説明・番組情報、さらに「同じシリーズ」の回。
 * 外枠（重なる窓か、1枚の画面か）は`DetailFrame`が持つ。操作は通常の表示の番組の詳細と同じ部品。
 * `inWindow`：重なる窓の中。同じシリーズの回は履歴に積まず、窓の中身を入れ替える
 */
export function ImmersiveDetail({
  data,
  via,
  nav,
  maintenanceTime,
  inWindow = false,
}: {
  /** 番組の詳細に必要なデータ */
  data: ProgramDetailData;
  /** 詳細を開いた画面。再生画面の戻り先に引き継ぐ */
  via: DetailVia;
  /** 上のメニューで強調している項目。同じシリーズの回へ移るときに引き継ぐ */
  nav: DetailNav;
  /** メンテナンスの時刻（`HH:mm`）。「残す」をやめる確認の文に使う */
  maintenanceTime: string;
  /** 重なる窓の中か */
  inWindow?: boolean;
}) {
  const {
    program,
    item,
    state,
    info,
    seriesCard,
    watch,
    cm,
    reservation,
    gapNote,
    backupNote,
    resumeSec,
  } = data;
  const art = summarizeRow(item).target;
  const play = playActionOf(state);
  const note = statusNote(state);
  const description = displayText(program.description?.trim() ?? '');
  const download = downloadOptionsOfGuide({
    convertedMediaId: state.status.kind === 'converted' ? state.status.mediaId : null,
    broadcastMediaId: state.broadcastMediaId,
    media: program.media,
  });
  const reserveBadge =
    reservation?.card == null || reservationBadge(reservation.card) === '録画中'
      ? null
      : reservationBadge(reservation.card);
  const reserveNote = reservation?.card == null ? null : reservationNote(reservation.card);
  const recordedByReservation = hasReservedRecording(program.media);
  const canDelete = canDeleteByHand(program.media, reservation?.card?.status === 'recording');
  const activeReservation =
    reservation?.card != null && reservationBadge(reservation.card) !== null
      ? { id: reservation.card.id, status: reservation.card.status }
      : null;
  const channelName = displayText(item.channelName);

  const noteItems = (
    <>
      {info === null ? null : <ProgramInfo info={info} hideGenres part="facts" />}
      {seriesCard == null ? null : <SeriesNote card={seriesCard} className={styles.note} />}
      {seriesCard != null && reservation?.seriesRuleId != null ? (
        <p className={styles.note}>{alwaysReserveStateNote(seriesCard.name)}</p>
      ) : null}
      {reserveNote === null ? null : (
        <p className={styles.note}>
          {reserveNote}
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
        <p className={styles.note}>{cm === 'detecting' ? CM_DETECTING_NOTE : CM_WAITING_NOTE}</p>
      ) : null}
      <KeptOthersNote names={program.keptOthers} className={styles.note} />
      {program.kept ? (
        <KeepCopyNote
          programId={program.id}
          state={program.broadcastCopy}
          percent={program.broadcastCopyPercent}
          drOnly={
            !program.media.some((m) => m.kind === 'converted' && m.status === 'ready' && !m.deleted)
          }
          className={styles.note}
        />
      ) : null}
    </>
  );

  return (
    <article className={styles.window}>
      <div className={styles.hero}>
        <div className={styles.heroArt}>
          <ProgramArt
            mediaId={art?.mediaId ?? null}
            hasThumbnail={art?.hasThumbnail ?? false}
            tone={genreTone(item.genres)}
            eager
          />
        </div>
        <div className={styles.heroFade} aria-hidden="true" />
        <div className={styles.heroText}>
          <h1 className={styles.title}>{displayText(program.name)}</h1>
          <div className={styles.actions}>
            {play.kind === 'watch' ? (
              <PlayNow programId={program.id}>
                <LinkButton href={detailWatchHref(play.mediaId, via)} variant="primary">
                  {resumeSec === null ? '再生する' : resumeLabel(resumeSec)}
                </LinkButton>
              </PlayNow>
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
          </div>
          <div className={styles.tools}>
            {play.kind === 'watch' && resumeSec !== null ? (
              <PlayNow programId={program.id}>
                <RoundLink href={detailWatchHref(play.mediaId, via, true)} label="最初から">
                  <path d="M6 5v14M19 5.5v13L9 12z" />
                </RoundLink>
              </PlayNow>
            ) : null}
            {state.canKeep || program.kept ? (
              <KeepButton
                programId={program.id}
                {...keepButtonProps(program)}
                copyState={program.broadcastCopy}
                retention={keepRetentionOf(program.media)}
                maintenanceTime={maintenanceTime}
                round
              />
            ) : null}
            <LikeButton programId={program.id} liked={program.liked === true} round />
            {state.canKeep || seriesCard != null || canDelete || hasDownloadOptions(download) ? (
              <DetailMore>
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
                    after={{ kind: 'go', href: '/programs' }}
                  />
                ) : null}
                {hasDownloadOptions(download) ? <DownloadButton options={download} /> : null}
              </DetailMore>
            ) : null}
          </div>
        </div>
      </div>
      <div className={styles.body}>
        <div className={styles.main}>
          <p className={styles.meta}>
            <span>{channelName}</span>
            <span>
              {formatStart(program.startAt)}〜{formatClock(program.endAt)}
            </span>
            <GenreMark genres={item.genres} mode="all" />
          </p>
          <div className={styles.badges}>
            <KeptBadge mine={program.keptMine} common={program.keptCommon} />
            {reserveBadge === null ? null : (
              <PopIn>
                <Badge tone={reserveBadge === RESERVE_CONFLICT_BADGE ? 'danger' : 'reserve'}>
                  {reserveBadge}
                </Badge>
              </PopIn>
            )}
            {recordedByReservation && reserveBadge === null ? (
              <Badge tone="reserve">{RESERVED_RECORDING_BADGE}</Badge>
            ) : null}
            <Badge tone={statusTone(state.status.kind)}>{statusLabel(state.status)}</Badge>
            {cm === 'ready' ? <Badge tone="cm">{CM_SKIP_BADGE}</Badge> : null}
            {summarizeRow(item).headMissing ? <Badge>{HEAD_MISSING_LABEL}</Badge> : null}
          </div>
          {description === '' ? null : <p className={styles.description}>{description}</p>}
          {/* 番組内容・出演者などの長い文は、右の細い列ではなく説明の下に置き、閉じて始める */}
          {info === null || describeProgramInfo(info).sections.length === 0 ? null : (
            <DetailMoreInfo>
              <ProgramInfo info={info} hideGenres part="sections" />
            </DetailMoreInfo>
          )}
          {reservation === null || activeReservation !== null ? null : (
            <ReserveWarning
              conflicts={reservation.conflicts}
              day={broadcastDayOf(program.startAt)}
              className={styles.warning}
            />
          )}
        </div>
        <div className={styles.notes}>{noteItems}</div>
      </div>
      {data.episodes.length === 0 ? null : (
        <section className={styles.series} aria-labelledby="immersive-series">
          <h2 id="immersive-series" className={styles.seriesTitle}>
            同じシリーズの回
          </h2>
          <ul className={styles.episodes}>
            {data.episodes.map((episode) => {
              const body = (
                <>
                  <span className={styles.episodeArt}>
                    <ProgramArt
                      mediaId={episode.mediaId}
                      hasThumbnail={episode.hasThumbnail}
                      label={displayText(episode.title)}
                    />
                  </span>
                  <span className={styles.episodeBody}>
                    <span className={styles.episodeTitle}>{displayText(episode.title)}</span>
                    <span className={styles.episodeWhen}>{formatStart(episode.startAt)}</span>
                  </span>
                </>
              );
              const href = seriesEpisodeHref(episode.programId, nav);
              return (
                <li key={episode.programId}>
                  {inWindow ? (
                    // 窓の中身を入れ替える。履歴に積まず（replace）、閉じるとき開く前の画面へ戻れるようにする
                    <Link href={href} replace scroll={false} className={styles.episode}>
                      {body}
                    </Link>
                  ) : (
                    // 1枚の画面では、画面の移動にすると重なる窓が割り込むので、読み込み直す
                    <a href={href} className={styles.episode}>
                      {body}
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </article>
  );
}
