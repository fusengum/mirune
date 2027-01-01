/**
 * 検索の結果の番組カード（検索画面）。
 *
 * @see docs/design/search-browse.md §4.3
 * @module
 */

import { captionLineSources } from '@mirune/shared/db';
import { displayText } from '@mirune/shared/domain';
import type { ProgramScenes } from '../../lib/caption-search';
import { formatStart } from '../../lib/format';
import {
  decideProgramState,
  genreTone,
  hasReservedRecording,
  playActionOf,
  statusLabel,
} from '../../lib/guide-status';
import { RESERVED_RECORDING_BADGE } from '../../lib/reservation-messages';
import type { SearchItem } from '../../lib/search';
import { sourceBadgeText } from '../../lib/search-messages';
import { cardOverlay } from '../../lib/search-tile';
import { Badge } from '../Badge';
import { GenreMark } from '../GenreMark';
import { KeptBadge } from '../KeptBadge';
import { ProgramCard } from '../ProgramCard';
import { SceneLines } from './SceneLines';

const GAP = '　';

/**
 * 検索の結果の番組カードを表示する。
 *
 * サムネイル・番組名・日時と局・バッジを押すと詳細（`href`）。当たった場面はカードの下に1つめを出す
 * （再生できる番組のみ。場面からは直接再生する）。
 */
export function ProgramTile({
  item,
  href,
  now,
  scenes,
}: {
  /** 検索の結果の1件 */
  item: SearchItem;
  /** カードを押したときの詳細のURL */
  href: string;
  /** 現在時刻（放送前・放送中・放送後の判定に使う） */
  now: Date;
  /** 字幕から当たった場面。字幕から探していないときは未指定 */
  scenes?: ProgramScenes | undefined;
}) {
  const state = decideProgramState({ media: item.media, startAt: item.startAt, now });
  const play = playActionOf(state);
  return (
    <ProgramCard
      href={href}
      art={{
        mediaId: item.thumbnailMediaId,
        hasThumbnail: item.thumbnailMediaId !== null,
        tone: genreTone(item.genres),
        label: displayText(item.name),
      }}
      channelName={displayText(item.channelName)}
      durationMs={item.endAt.getTime() - item.startAt.getTime()}
      overlay={cardOverlay(state.status)}
      progress={null}
      title={displayText(item.name)}
      meta={`${formatStart(item.startAt)}${GAP}${displayText(item.channelName)}`}
      dim={state.dim}
      scroll={false}
      badges={
        <>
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
          {scenes === undefined
            ? null
            : captionLineSources.map((source) =>
                scenes.counts[source] <= 0 ? null : (
                  <Badge key={source} tone="caption">
                    {sourceBadgeText(source, scenes.counts[source])}
                  </Badge>
                ),
              )}
        </>
      }
      after={
        scenes === undefined || scenes.scenes.length === 0 || play.kind !== 'watch' ? null : (
          <SceneLines scenes={scenes.scenes} mediaId={play.mediaId} />
        )
      }
    />
  );
}
