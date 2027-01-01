/**
 * 番組表の表（局を列、時刻を縦に並べたグリッド）。サーバーで描く。
 *
 * @see docs/design/guide.md §10.3
 * @see docs/design/guide.md §10.4
 * @module
 */

import Link from 'next/link';
import type { CSSProperties } from 'react';
import { statusLabel } from '../lib/guide-status';
import type { GuideView } from '../lib/guide';
import type { GuideScope } from '../lib/guide-scope';
import { type GuideDay, MINUTES_PER_DAY, hourLabels } from '../lib/guide-time';
import { type GuideCell, type GuideColumn, guideHref } from '../lib/guide-view';
import { detailHref } from '../lib/immersive-detail';
import { guideBandMeta } from '../lib/immersive-guide';
import { UNWATCHABLE_LABEL, UNWATCHABLE_MARK } from '../lib/channel-access-messages';
import { KeptBadge } from './KeptBadge';
import { PopIn } from './PopIn';
import { Badge, type BadgeTone } from './Badge';
import styles from './Guide.module.css';
import { NowLine } from './GuideScroller';

interface Props {
  /** 局ごとの列 */
  columns: GuideColumn[];
  /** 表示する放送日 */
  day: GuideDay;
  /** 表示する放送の種類 */
  type: GuideView;
  /** 表に出す局の範囲 */
  scope: GuideScope;
  /** 選んでいる番組のid。選んでいなければnull */
  selectedId: number | null;
  /** イマーシブ：セルは番組の詳細へのリンクで、金の枠と下のバーの材料（data属性）を持つ */
  immersive?: boolean;
}

/**
 * セルの中に出す状態のバッジを決める。録っていない・放送前はバッジを出さない（薄く出す／何も付けない）。
 *
 * @param cell 番組のセル
 * @returns バッジの色と文言、目立たせないか。出さないときはnull
 */
function statusBadge(cell: GuideCell): { tone: BadgeTone; label: string; quiet: boolean } | null {
  const { status } = cell.state;
  switch (status.kind) {
    case 'converted':
    case 'dr_stored':
      // 「再生できます」はスマホでは省く（番組を選ぶと詳細に出る）
      return { tone: 'plain', label: statusLabel(status), quiet: true };
    case 'converting':
    case 'queued':
    case 'recording':
      return { tone: 'plain', label: statusLabel(status), quiet: false };
    case 'failed':
      return { tone: 'danger', label: statusLabel(status), quiet: false };
    case 'broadcast_only':
    case 'cancelled':
    case 'failed_kept':
      return { tone: 'broadcast', label: statusLabel(status), quiet: false };
    case 'upcoming':
    case 'missing':
      return null;
  }
}

const TONE_CLASS = {
  news: styles.toneNews,
  drama: styles.toneDrama,
  variety: styles.toneVariety,
  sports: styles.toneSports,
  anime: styles.toneAnime,
  info: styles.toneInfo,
  music_movie: styles.toneMusicMovie,
  none: styles.toneNone,
} as const;

/** 予約の枠 */
const RESERVE_FRAME_CLASS = {
  reserved: styles.reserved,
  waiting: styles.reserveWaiting,
  conflict: styles.reserveConflict,
} as const;

/** 時刻と状態の名前のあいだの全角の空白 */
const GAP = '\u3000';

const minutesCss = (minutes: number): string =>
  `calc(var(--guide-hour-px) / 60 * ${minutes.toFixed(3)})`;

function Cell({
  cell,
  selected,
  href,
  channelLabel,
  immersive,
}: {
  cell: GuideCell;
  selected: boolean;
  href: string;
  channelLabel: string;
  immersive: boolean;
}) {
  const badge = statusBadge(cell);
  const className = [
    styles.cell,
    TONE_CLASS[cell.tone],
    // 放送前の番組は、色を薄くするのみ（斜線は「録画していません」の意味なので、透かさない）
    cell.state.status.kind === 'upcoming' ? styles.upcoming : cell.state.dim ? styles.dim : '',
    cell.tiny ? styles.tiny : '',
    cell.reserve === null ? '' : RESERVE_FRAME_CLASS[cell.reserve.frame],
  ]
    .filter((name) => name !== '')
    .join(' ');
  // 広げたとき（GuideScrollerがdata-expandedを付ける）に使う、元の位置と高さ。下端に寄せるときの下からの距離も
  const style = {
    '--cell-top': minutesCss(cell.startMin),
    '--cell-height': minutesCss(cell.lengthMin),
    '--cell-bottom': minutesCss(MINUTES_PER_DAY - cell.startMin - cell.lengthMin),
  } as CSSProperties;
  const link = (
    <Link
      href={href}
      prefetch={false}
      scroll={false}
      className={className}
      style={style}
      data-guide-cell=""
      data-tone={cell.tone}
      {...(cell.genreTitle === null ? {} : { title: `ジャンル：${cell.genreTitle}` })}
      {...(cell.tiny ? { 'data-guide-tiny': '' } : {})}
      {...(cell.reserve === null ? {} : { 'data-reserved': '' })}
      {...(selected ? { 'aria-current': 'true' as const } : {})}
      {...(immersive
        ? {
            'data-program': String(cell.programId),
            'data-cell-title': cell.name,
            'data-cell-meta': guideBandMeta({
              channel: channelLabel,
              timeRange: cell.timeRange,
              genre: cell.genre,
            }),
          }
        : {})}
    >
      {/*
        開始の分・番組名・ジャンルの名前・状態のバッジ。表を下へスクロールしてセルの上の端が隠れても、セルが見えている間は
        局の見出しの下に貼り付く（CSSのsticky。セルの下の端まで来ると、セルと一緒にスクロールして隠れる）
      */}
      <span className={styles.cellHead}>
        <span className={styles.mark}>{cell.startMinute}</span>
        <span className={styles.title}>{cell.name}</span>
        {/* ジャンルの名前。セルが十分に長いときはふだんから、短いときは広げたときだけ出す（色だけに頼らない） */}
        {cell.genre === null ? null : (
          <span
            className={cell.showDescription ? styles.genre : `${styles.genre} ${styles.genreMore}`}
          >
            {cell.genre}
          </span>
        )}
        {/* 状態のバッジも見出しと一緒に貼り付く（放送中の長い番組をスクロールしても「録画中」が見える） */}
        {cell.kept || cell.reserve?.badge != null || badge !== null ? (
          <span className={styles.badges}>
            {/* 狭いセルなので「残」の1字に縮める（読み上げには「削除対象外」）。共通は短いのでそのまま */}
            <KeptBadge
              mine={cell.keptMine}
              common={cell.kept && !cell.keptMine}
              short
              className={styles.solid}
            />
            {/* 予約のバッジ（青の塗り。チューナー不足は赤の塗りに注意の記号）。録画中は状態のバッジに任せる */}
            {cell.reserve?.badge == null ? null : cell.reserve.frame === 'conflict' ? (
              <Badge tone="danger" className={styles.conflictSolid}>
                <span aria-hidden="true">⚠ </span>
                {cell.reserve.badge}
              </Badge>
            ) : (
              // 予約を取った直後に現れたときだけ弾む（イマーシブ。PopIn）
              <PopIn immersiveOnly>
                <Badge
                  tone="reserve"
                  className={cell.reserve.frame === 'waiting' ? undefined : styles.reserveSolid}
                >
                  {cell.reserve.badge}
                </Badge>
              </PopIn>
            )}
            {badge === null ? null : (
              <Badge tone={badge.tone} className={badge.quiet ? styles.quiet : undefined}>
                {badge.label}
              </Badge>
            )}
          </span>
        ) : null}
      </span>
      {cell.description === null ? null : (
        <span className={cell.showDescription ? styles.desc : `${styles.desc} ${styles.descMore}`}>
          {cell.description}
        </span>
      )}
      {/* 広げたときだけ出す：番組の時刻と、バッジのない状態の名前 */}
      <span className={styles.more}>
        {cell.timeRange}
        {badge === null ? `${GAP}${statusLabel(cell.state.status)}` : ''}
      </span>
    </Link>
  );
  return link;
}

/**
 * 局を列、時刻を縦に並べた表。サーバーで描く（番組はどのセルも`<a>`で、選ぶと詳細が変わる）。
 * 局の見出しと時刻の列は、スクロールしても貼りつく。
 */
export function GuideGrid({ columns, day, type, scope, selectedId, immersive = false }: Props) {
  const hours = hourLabels();
  const style = { '--guide-cols': columns.length } as CSSProperties;
  return (
    <div className={styles.inner} style={style}>
      <div className={styles.headRow}>
        <div className={styles.corner} />
        {columns.map(({ channel, label, number, typeStart }) => (
          <div
            key={channel.id}
            className={[
              styles.channel,
              channel.logoVersion === null ? '' : styles.channelHasLogo,
              typeStart === null ? '' : styles.typeStart,
            ]
              .filter((name) => name !== '')
              .join(' ')}
            title={number === null ? label : `${number} ${label}`}
          >
            {/* 全種類の表の、種別の変わり目のラベル */}
            {typeStart === null ? null : <span className={styles.typeTag}>{typeStart}</span>}
            {number === null ? null : <span className={styles.channelNo}>{number}</span>}
            {channel.logoVersion === null ? null : (
              // 局名が隣にあるので、画像の代替テキストは空（装飾）。ロゴがない局は文字の見出しのみ
              // eslint-disable-next-line @next/next/no-img-element
              <img
                className={styles.channelLogo}
                src={`/api/channels/${channel.id}/logo?v=${channel.logoVersion}`}
                alt=""
                decoding="async"
              />
            )}
            <span
              className={
                channel.logoVersion === null
                  ? styles.channelName
                  : `${styles.channelName} ${styles.channelNameWithLogo}`
              }
            >
              {label}
            </span>
            {channel.unwatchable === true ? (
              <span
                className={styles.unwatchable}
                role="img"
                aria-label={UNWATCHABLE_LABEL}
                title={UNWATCHABLE_LABEL}
              >
                {UNWATCHABLE_MARK}
              </span>
            ) : null}
          </div>
        ))}
      </div>
      <div className={styles.body} data-guide-body>
        <div className={styles.times}>
          {hours.map((hour, index) => (
            <div key={index} className={styles.hour}>
              {hour}
            </div>
          ))}
        </div>
        {columns.map(({ channel, label, cells, typeStart }) => (
          <div
            key={channel.id}
            className={typeStart === null ? styles.column : `${styles.column} ${styles.typeStart}`}
            role="group"
            aria-label={label}
          >
            {cells.length === 0 ? <p className={styles.noInfo}>番組情報がありません</p> : null}
            {cells.map((cell) => (
              <Cell
                key={cell.programId}
                cell={cell}
                selected={cell.programId === selectedId}
                href={
                  immersive
                    ? detailHref(cell.programId, 'guide')
                    : guideHref({ day, type, scope, programId: cell.programId })
                }
                channelLabel={label}
                immersive={immersive}
              />
            ))}
          </div>
        ))}
        <NowLine day={day} />
        {/* イマーシブ：選んでいる番組を追う金の枠（GuideScrollerが位置を書く。1つだけ） */}
        {immersive ? <div className={styles.ring} data-guide-ring="" aria-hidden="true" /> : null}
      </div>
    </div>
  );
}
