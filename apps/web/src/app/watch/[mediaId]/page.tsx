/**
 * `/watch/{mediaId}` 再生の画面。プレイヤーと、番組の情報・操作を並べる。
 *
 * @module
 */
import {
  displayText,
  describeAudios,
  describeProgramInfo,
  isProgramInfoEmpty,
} from '@mirune/shared/domain';
import { listLikedProgramIds } from '@mirune/shared/db';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { AppShell } from '../../../components/AppShell';
import { ImmersiveWatch } from '../../../components/immersive/ImmersiveWatch';
import { getDisplayMode } from '../../../lib/display-mode-server';
import { AlwaysKeepButton } from '../../../components/AlwaysKeepButton';
import { Badge } from '../../../components/Badge';
import { SceneSearchCard } from '../../../components/SceneSearchCard';
import { WatchBackBand } from '../../../components/WatchBackBand';
import { WatchDeleteButton } from '../../../components/WatchDeleteButton';
import { DownloadButton } from '../../../components/DownloadButton';
import { KeepButton } from '../../../components/KeepButton';
import { KeepCopyNote } from '../../../components/KeepCopyNote';
import { LikeButton } from '../../../components/LikeButton';
import { ProgramInfo } from '../../../components/ProgramInfo';
import { SeriesCard } from '../../../components/SeriesCard';
import { SeriesNote } from '../../../components/SeriesNote';
import { Player } from '../../../components/Player';
import { REMOTE_SLOT_ID } from '../../../lib/player-bml';
import { WatchCard } from '../../../components/WatchCard';
import { audioSearchAvailable, loadSceneCardState } from '../../../lib/audio-search';
import { getAutoSkipCm } from '../../../lib/cm-playback';
import { getAutoOpenDataBroadcast, getCaptionsOn } from '../../../lib/viewer-prefs';
import { requireViewer } from '../../../lib/current-user';
import { requireSetupDone } from '../../../lib/setup-state';
import { getDb } from '../../../lib/db';
import { formatExpiry, programMeta, qualityLabel } from '../../../lib/format';
import { watchBackTarget, watchEntryOf } from '../../../lib/watch-back';
import { type BackPathTarget, NAV_COOKIE, describeBackPath } from '../../../lib/watch-back-nav';
import { earliestBroadcastHint } from '../../../lib/watch-source';
import { describeDetachedUntil } from '../../../lib/detached-messages';
import { type DownloadGroup, hasDownloadOptions } from '../../../lib/download-options';
import { downloadPartHeading } from '../../../lib/download-messages';
import { keepButtonProps } from '../../../lib/keep-ownership';
import { KeptBadge, KeptOthersNote } from '../../../components/KeptBadge';
import { getMaintenanceTime } from '../../../lib/keeps';
import { getWatchTarget } from '../../../lib/programs';
import {
  RESERVED_RECORDING_BADGE,
  RESERVED_RECORDING_NOTE,
} from '../../../lib/reservation-messages';
import { getNextEpisode, getProgramSeriesCard, listSeriesEpisodes } from '../../../lib/series';
import { getPlayerCaptionFont } from '../../../lib/caption-fonts';
import { getDefaultResolution } from '../../../lib/users';
import { resumeLineSecOf } from '../../../lib/player-line';
import { describeGaps, parseSceneSec } from '../../../lib/watch-messages';
import { initialWantedVariant } from '../../../lib/watch-timeline';
import { getWatchState } from '../../../lib/watch-states';
import styles from './page.module.css';

export const metadata: Metadata = { title: '再生' };
export const dynamic = 'force-dynamic';

/** 再生のページ。来た画面（`from`・`via`など）と開始位置はURLのクエリで受ける */
export default async function WatchPage({
  params,
  searchParams,
}: {
  /** ルートの`[mediaId]`（再生する映像の番号） */
  params: Promise<{ mediaId: string }>;
  /** URLのクエリ。来た画面（`from`・`via`など）と開始位置`t`を受ける */
  searchParams: Promise<{
    from?: string | string[];
    via?: string | string[];
    t?: string | string[];
  }>;
}) {
  await requireSetupDone();
  const user = await requireViewer(`/watch/${(await params).mediaId}`);

  const raw = (await params).mediaId;
  if (!/^\d{1,15}$/.test(raw)) notFound();
  const db = getDb();
  const media = await getWatchTarget(db, Number(raw), user.id);
  if (media === null) notFound();
  const query = await searchParams;
  const back = watchBackTarget(query.from);
  // 戻る先は来た画面（クライアントが覚えたもののcookieのコピー）。分からないときは?from=と録画一覧（lib/watch-back.ts）
  const originUrl = (await cookies()).get(NAV_COOKIE)?.value;
  const initialBack: BackPathTarget =
    (originUrl === undefined ? null : describeBackPath(decodeURIComponent(originUrl))) ?? back;
  // プレーヤーは番組のすべての録画をつないだタイムラインで動く。タイムラインができない（長さのない録画だけ）ときは開いた録画1つ分
  const line = media.timeline ?? media.openTimeline;
  const [
    defaultResolution,
    maintenanceTime,
    seriesCard,
    watchState,
    autoSkipCm,
    captionsOn,
    dataBroadcastAuto,
    sceneCard,
    likedIds,
    captionFont,
  ] = await Promise.all([
    getDefaultResolution(db, user.id),
    getMaintenanceTime(db),
    getProgramSeriesCard(db, media.program.id, user.id),
    getWatchState(db, user.id, media.program.id),
    // 区間のない番組では使わないので読まない
    line.parts.every((p) => p.cm === null) ? Promise.resolve(false) : getAutoSkipCm(db, user.id),
    getCaptionsOn(db, user.id),
    getAutoOpenDataBroadcast(db, user.id),
    // 字幕か音声の行がある番組（と、字幕がなく文字起こし待ちの番組）にのみ「場面を探す」を出す
    audioSearchAvailable().then((available) => loadSceneCardState(db, media.program.id, available)),
    listLikedProgramIds(db, user.id, [media.program.id]),
    getPlayerCaptionFont(db, user.id),
  ]);
  // 同じシリーズのほかの回（再生できるもの。新しい順に数本）
  const [episodes, nextInfo] =
    seriesCard === null
      ? [[], null]
      : await Promise.all([
          listSeriesEpisodes(db, {
            seriesId: seriesCard.seriesId,
            excludeProgramId: media.program.id,
            userId: user.id,
          }),
          // 「次の回」の行（見終わった時点では聞き直す。docs/design/series-playthrough.md §5.2）
          getNextEpisode(db, { programId: media.program.id, userId: user.id }),
        ]);
  // ほかに再生できる回がなければ、同じシリーズのカードは出さない。シリーズの文と「毎回残す」は番組のカードへ
  const showSeriesCard = seriesCard !== null && episodes.length > 0;
  const now = new Date();

  const { program } = media;
  const hasInfo = !isProgramInfoEmpty(describeProgramInfo(media.info));
  const description = displayText(program.description?.trim() ?? '');
  const quality = qualityLabel(media.quality);
  // 録画が分かれた番組：「DR」はどれかの録画に残っていれば、削除の期限は録画ごとの期限のうち最も早いもの
  const hasBroadcast = line.parts.some((p) => p.broadcast !== null);
  const earliestExpiry =
    line.parts
      .flatMap((p) => (p.converted?.expiresAt == null ? [] : [p.converted.expiresAt]))
      .sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
  // 残しているときはバッジ「削除対象外」で分かるので、「削除されません」の文は出さない
  const expiry = media.kept ? null : formatExpiry(earliestExpiry, false, now);
  // 残した番組の放送画質（コピー待ち・コピー済み・上書き済みで残せなかった）と、全録から外した局の放送画質の期間
  const detachedNote =
    media.broadcast?.stored === 'detached'
      ? describeDetachedUntil(media.broadcast.availableUntil)
      : null;
  // ダウンロードできる映像：変換済みと、残っているDR（放送画質）。録画が2つ以上なら録画ごとの見出しで分ける
  const downloadGroups: DownloadGroup[] = media.downloadParts.map((p) => ({
    key: p.key,
    heading: downloadPartHeading(p.recordedFrom, p.durationMs),
    options: { converted: p.converted, broadcast: p.broadcast },
  }));
  const download = {
    converted: downloadGroups.flatMap((g) => g.options.converted ?? []).at(0) ?? null,
    broadcast: downloadGroups.flatMap((g) => g.options.broadcast ?? []).at(0) ?? null,
  };
  // 表の長さ：タイムラインの全長（番組の録画のつながり。録画が1つなら、その録画の長さ）
  const durationMs = line.totalSec * 1000;
  // 続きから再生する位置（タイムラインの秒）。続きがなければnull。録画がない区間にあるときは次の録画の頭
  const resumeSec = resumeLineSecOf(line, watchState);
  // 場面から開いたとき（キャプチャの「この場面から再生」。`?t=<タイムラインの秒>`）は、続きより先にその場面から
  const sceneSec = parseSceneSec(query.t, line.totalSec);
  const gapNote = describeGaps(line.gaps, program.startAt, line.offsetMs);
  // 日時と局。PCは番組のカードの番組名の下、スマホは上部のバーに出す
  const when = programMeta({
    startAt: program.startAt,
    durationMs,
    channelName: program.channelName,
  });

  const playerNode = (
    <Player
      // 番組の単位。同じ番組の別の録画の番号で開き直しても、作り直さない
      key={program.id}
      programId={program.id}
      timeline={line}
      programStartAt={program.startAt}
      programEndSec={(program.durationMs - line.offsetMs) / 1000}
      broadcastHint={earliestBroadcastHint(line, now)}
      initialVariant={initialWantedVariant(line)}
      sourceHeight={media.sourceHeight}
      defaultResolution={defaultResolution}
      captionFont={captionFont}
      resumeSec={resumeSec}
      sceneSec={sceneSec}
      audios={describeAudios(media.info.audios)}
      autoSkipCm={autoSkipCm}
      captionsOn={captionsOn}
      dataBroadcastAutoOpen={dataBroadcastAuto}
      // 放送の字幕の行がなく、音声の文字起こしの行がある番組は、字幕の代わりに文字起こしを出せる
      transcript={sceneCard.kind === 'search' && sceneCard.audio && !sceneCard.captions}
      entry={watchEntryOf(query.via, query.from)}
      posterUrl={
        media.thumbnailMediaId === null ? null : `/api/thumbnails/${media.thumbnailMediaId}`
      }
    />
  );
  const headNode = (
    <div className={styles.head}>
      <h1 className={styles.title}>{displayText(program.name)}</h1>
      <div className={styles.badges}>
        <span className={styles.when}>{when}</span>
        <KeptBadge mine={media.keptMine} common={media.keptCommon} />
        {media.reserved ? <Badge tone="reserve">{RESERVED_RECORDING_BADGE}</Badge> : null}
        {hasBroadcast ? <Badge tone="broadcast">DR</Badge> : null}
        {quality === null ? null : <Badge>{quality}</Badge>}
        {expiry === null ? null : <span className={styles.meta}>{expiry}</span>}
      </div>
      <KeptOthersNote names={media.keptOthers} className={styles.note} />
      {media.kept ? (
        <KeepCopyNote
          programId={program.id}
          state={media.broadcastCopy}
          percent={media.broadcastCopyPercent}
          drOnly={media.converted === null}
          className={styles.note}
        />
      ) : null}
      {seriesCard === null || showSeriesCard ? null : (
        <SeriesNote card={seriesCard} className={styles.note} />
      )}
      {detachedNote === null ? null : (
        <p className={styles.note} role="status">
          {detachedNote}
        </p>
      )}
      {media.reserved ? <p className={styles.note}>{RESERVED_RECORDING_NOTE}</p> : null}
    </div>
  );
  const descriptionText = description === '' ? null : description;
  const detailsNode = hasInfo ? <ProgramInfo info={media.info} /> : null;
  const actionsNode = (
    <div className={styles.actions}>
      <KeepButton
        programId={program.id}
        {...keepButtonProps(media)}
        copyState={media.broadcastCopy}
        retention={{
          converted: media.converted?.expiresAt ?? null,
          broadcast: media.broadcast?.expiresAt ?? null,
        }}
        maintenanceTime={maintenanceTime}
      />
      <LikeButton programId={program.id} liked={likedIds.length > 0} />
      {hasDownloadOptions(download) ? (
        <DownloadButton
          options={download}
          {...(downloadGroups.length >= 2 ? { parts: downloadGroups } : {})}
        />
      ) : null}
      {seriesCard === null || showSeriesCard ? null : (
        <AlwaysKeepButton target={{ programId: program.id }} enabled={seriesCard.alwaysKeep} />
      )}
      {media.deletableByHand ? (
        <WatchDeleteButton
          programId={program.id}
          kept={media.kept}
          initial={initialBack}
          fallback={back}
        />
      ) : null}
    </div>
  );
  const footerNode =
    gapNote === null ? null : (
      <div className={styles.others}>
        <p className={styles.othersNote}>{gapNote}</p>
      </div>
    );
  const seriesNode = showSeriesCard ? (
    <SeriesCard
      programId={program.id}
      card={seriesCard}
      episodes={episodes}
      next={nextInfo?.next ?? null}
      autoNext={nextInfo?.autoNext ?? true}
      from={back.from}
    />
  ) : null;
  const sceneNode =
    sceneCard.kind === 'none' ? null : (
      <SceneSearchCard
        programId={program.id}
        mediaId={media.mediaId}
        from={back.from}
        state={sceneCard}
      />
    );

  // イマーシブ（docs/design/immersive-mode.md §19）：映像が画面いっぱい。上のメニューは置かず、番組の情報は右の面（スマホの縦は映像の下）に
  if ((await getDisplayMode()) === 'immersive') {
    return (
      <ImmersiveWatch
        title={displayText(program.name)}
        when={when}
        backInitial={initialBack}
        backFallback={back}
        player={playerNode}
        head={headNode}
        actions={actionsNode}
        info={
          <div className={styles.immInfo}>
            {descriptionText === null ? null : (
              <p className={styles.immDescription}>{descriptionText}</p>
            )}
            {detailsNode === null ? null : (
              <details className={styles.immDetails}>
                <summary className={styles.immSub}>番組情報</summary>
                {detailsNode}
              </details>
            )}
            {footerNode}
          </div>
        }
        series={seriesNode}
        scene={sceneNode}
      />
    );
  }

  return (
    <AppShell
      active={initialBack.active}
      band={<WatchBackBand initial={initialBack} fallback={back} note={when} />}
    >
      <div className={styles.layout}>
        <div className={styles.main}>
          {playerNode}
          <WatchCard
            head={headNode}
            description={descriptionText}
            details={detailsNode}
            actions={actionsNode}
            footer={footerNode}
          />
        </div>
        <div className={styles.aside}>
          {/* データ放送が開いている間、Playerがここにリモコンを出す */}
          <div id={REMOTE_SLOT_ID} className={styles.remoteSlot} />
          {seriesNode}
          {sceneNode}
        </div>
      </div>
    </AppShell>
  );
}
