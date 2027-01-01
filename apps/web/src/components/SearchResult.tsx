/**
 * 検索結果の1件。検索の画面（`/search`）で使用する。
 *
 * @see docs/design/search-browse.md §4
 * @module
 */
import { captionLineSources } from '@mirune/shared/db';
import { displayText } from '@mirune/shared/domain';
import Link from 'next/link';
import { formatClock, formatStart } from '../lib/format';
import {
  decideProgramState,
  hasReservedRecording,
  playActionOf,
  statusLabel,
} from '../lib/guide-status';
import { KeptBadge } from './KeptBadge';
import { RESERVED_RECORDING_BADGE } from '../lib/reservation-messages';
import type { ProgramScenes } from '../lib/caption-search';
import type { SearchItem } from '../lib/search';
import {
  type SnippetPart,
  extendedText,
  makeSnippet,
  matchFieldLabels,
  matchedFields,
} from '../lib/search-query';
import { sourceBadgeText } from '../lib/search-messages';
import { Badge } from './Badge';
import { GenreMark } from './GenreMark';
import { LinkButton } from './LinkButton';
import { SceneLines } from './search/SceneLines';
import styles from './SearchResult.module.css';
import { Thumbnail } from './Thumbnail';

/** 日時と局名の間の空白（全角） */
const GAP = '　';

/** 当たった語を強調した抜き出しの文 */
function Snippet({ parts }: { parts: SnippetPart[] }) {
  return (
    <p className={styles.snippet}>
      {parts.map((part, index) =>
        part.mark ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>,
      )}
    </p>
  );
}

/**
 * 検索結果の1件。行の形は録画一覧の行に合わせる（つながった行、番組名の下に日時と局名、その下にバッジ）。
 * 番組名・日時・局・再生できるかのバッジ・当たった項目・当たった場所の抜き出し。
 * 番組名を押すと詳細のカードを開き（`detailHref`）、再生できる番組は「再生する」で再生画面へ行く。
 * 録っていない番組も出し、薄くして「録画していません」と分かるようにする。
 */
export function SearchResult({
  item,
  terms,
  detailHref,
  now,
  scenes,
}: {
  /** 検索で当たった番組 */
  item: SearchItem;
  /** 検索語（当たった項目と抜き出しの強調に使う） */
  terms: readonly string[];
  /** 詳細のカードを開く移動先 */
  detailHref: string;
  /** いまの時刻（番組の状態の判定に使う） */
  now: Date;
  /** 字幕・音声で当たった場面。なければundefined */
  scenes?: ProgramScenes | undefined;
}) {
  const state = decideProgramState({ media: item.media, startAt: item.startAt, now });
  const play = playActionOf(state);
  const fields = matchedFields(item, terms);
  const snippet =
    (fields.includes('description') ? makeSnippet(item.description ?? '', terms) : null) ??
    (fields.includes('extended') ? makeSnippet(extendedText(item.extended), terms) : null);

  return (
    <li className={`${styles.item} ${state.dim ? styles.dim : ''}`}>
      <Link
        href={detailHref}
        className={styles.thumb}
        aria-hidden="true"
        tabIndex={-1}
        scroll={false}
      >
        <Thumbnail
          mediaId={item.thumbnailMediaId ?? 0}
          hasThumbnail={item.thumbnailMediaId !== null}
          playMark={play.kind === 'watch'}
        />
      </Link>
      <div className={styles.body}>
        {/* 番組名、その下に日時と局名（録画一覧・ホームの行と同じ並び） */}
        <h2 className={styles.title}>
          <Link href={detailHref} scroll={false}>
            {displayText(item.name)}
          </Link>
        </h2>
        <p className={styles.meta}>
          {formatStart(item.startAt)}〜{formatClock(item.endAt)}
          {GAP}
          {displayText(item.channelName)}
        </p>
        <div className={styles.badges}>
          <Badge
            tone={
              state.status.kind === 'broadcast_only' ||
              state.status.kind === 'cancelled' ||
              state.status.kind === 'failed_kept'
                ? 'broadcast'
                : state.status.kind === 'failed'
                  ? 'danger'
                  : 'plain'
            }
          >
            {statusLabel(state.status)}
          </Badge>
          <KeptBadge mine={item.keptMine} common={item.keptCommon} />
          {hasReservedRecording(item.media) ? (
            <Badge tone="reserve">{RESERVED_RECORDING_BADGE}</Badge>
          ) : null}
          <GenreMark genres={item.genres} />
          {fields.map((field) => (
            <span key={field} className={styles.match}>
              {matchFieldLabels[field]}
            </span>
          ))}
          {/* 出どころごとのバッジ（字幕 3場面・音声 2場面）。色は同じ（字幕のバッジの色） */}
          {scenes === undefined
            ? null
            : captionLineSources.map((source) =>
                scenes.counts[source] <= 0 ? null : (
                  <Badge key={source} tone="caption">
                    {sourceBadgeText(source, scenes.counts[source])}
                  </Badge>
                ),
              )}
        </div>
        {snippet === null ? null : <Snippet parts={snippet} />}
      </div>
      <div className={styles.actions}>
        {play.kind === 'watch' ? (
          <LinkButton href={`/watch/${play.mediaId}?via=search`} variant="primary">
            再生する
          </LinkButton>
        ) : null}
        <LinkButton href={detailHref}>詳細</LinkButton>
      </div>
      {/* 場面は、行の下に幅いっぱいで並べる。押すと再生画面がその場面の少し手前から始まる（再生できる番組のみ） */}
      {scenes === undefined || scenes.scenes.length === 0 || play.kind !== 'watch' ? null : (
        <div className={styles.scenes}>
          <SceneLines scenes={scenes.scenes} mediaId={play.mediaId} />
        </div>
      )}
    </li>
  );
}
