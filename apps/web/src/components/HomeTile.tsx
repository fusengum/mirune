/**
 * ホームの入口のカード（「続きから視聴」「新しく録画された番組」）。
 *
 * @see docs/design/home.md §1.1
 * @module
 */

import { displayText } from '@mirune/shared/domain';
import { formatStart } from '../lib/format';
import { genreTone } from '../lib/guide-status';
import { detailHref } from '../lib/immersive-detail';
import { summarizeRow } from '../lib/program-row';
import type { ProgramListItem } from '../lib/programs';
import { RECORDING_BADGE, RESERVED_RECORDING_BADGE } from '../lib/reservation-messages';
import { listItemOverlay } from '../lib/search-tile';
import { FINISHED_BADGE } from '../lib/watch-messages';
import { Badge } from './Badge';
import { GenreMark } from './GenreMark';
import { KeptBadge } from './KeptBadge';
import { ProgramCard } from './ProgramCard';

const GAP = '　';

/**
 * ホームの入口のカード。
 * 「続きから視聴」は押すとすぐ続きから再生し、視聴した位置の線を付ける。「新しく録画された番組」は押すと詳細を開く。
 * 再生できる実体がない番組は出さない（録画一覧の行と同じ）
 */
export function HomeTile({
  item,
  section,
  drStore = false,
}: {
  /** 表示する番組 */
  item: ProgramListItem;
  /** どの入口のカードか */
  section: 'continue' | 'recent';
  /** DR（放送画質）のまま残す間か（「DRのみ」を出さない。docs/design/dr-store.md §16.5） */
  drStore?: boolean;
}) {
  const summary = summarizeRow(item);
  const { target } = summary;
  if (target === null) return null;
  const name = displayText(item.name);
  const channelName = displayText(item.channelName);
  const watch = item.watch;
  return (
    <ProgramCard
      href={
        section === 'continue' ? `/watch/${target.mediaId}?via=home` : detailHref(item.id, 'home')
      }
      art={{
        mediaId: target.mediaId,
        hasThumbnail: target.hasThumbnail,
        tone: genreTone(item.genres),
        label: name,
      }}
      channelName={channelName}
      durationMs={summary.durationMs}
      overlay={listItemOverlay(item)}
      progress={section === 'continue' && watch !== null && !watch.finished ? watch : null}
      title={name}
      meta={`${formatStart(item.startAt)}${GAP}${channelName}`}
      dim={false}
      badges={
        <>
          {watch?.finished === true ? <Badge>{FINISHED_BADGE}</Badge> : null}
          {summary.recording ? (
            <Badge>{RECORDING_BADGE}</Badge>
          ) : summary.drOnly && !drStore ? (
            <Badge tone="broadcast">DRのみ</Badge>
          ) : null}
          <KeptBadge mine={item.keptMine} common={item.keptCommon} />
          {item.reserved ? <Badge tone="reserve">{RESERVED_RECORDING_BADGE}</Badge> : null}
          <GenreMark genres={item.genres} />
        </>
      }
    />
  );
}
