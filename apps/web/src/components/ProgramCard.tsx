/**
 * 番組のカード。検索の結果とホームの入口で共通する。
 *
 * @see docs/design/search-browse.md §4.3
 * @module
 */
import Link from 'next/link';
import type { ReactNode } from 'react';
import { formatDuration } from '../lib/format';
import type { GenreTone } from '../lib/guide-status';
import { PROCESSING_LABEL, RECORDING_OVERLAY_LABEL } from '../lib/search-messages';
import type { CardOverlay } from '../lib/search-tile';
import { progressBarLabel, watchPercent } from '../lib/watch-messages';
import type { WatchProgress } from '../lib/watch-resume';
import { ProgramArt } from './immersive/ProgramArt';

/**
 * 番組のカード（検索の結果とホームの入口で共通。docs/design/search-browse.md §4.3）。
 * サムネイル（左上に局、右下に長さ、視聴した位置のバー、サムネイルがなければ録画中・処理中）・番組名・`meta`・バッジの行を押すと`href`へ。
 * `scroll`はNext.jsのLinkと同じ（検索は開いても位置を保つのでfalse）。`after`はカードの下に置くもの（検索の場面の行）。文字は表示用に整えたものを渡す
 */
export function ProgramCard({
  href,
  art,
  channelName,
  durationMs,
  overlay,
  progress,
  title,
  meta,
  badges,
  dim,
  scroll = true,
  after,
}: {
  /** 押したときの移動先 */
  href: string;
  /** サムネイル（なければジャンルの色とlabelで描く） */
  art: { mediaId: number | null; hasThumbnail: boolean; tone: GenreTone; label: string };
  /** 左上に出す局名 */
  channelName: string;
  /** 番組の長さ（ミリ秒） */
  durationMs: number;
  /** サムネイルに重ねる表示（録画中・処理中。なければnull） */
  overlay: CardOverlay;
  /** 視聴した位置。なければnull（バーを出さない） */
  progress: WatchProgress | null;
  /** 番組名 */
  title: string;
  /** 番組名の下の補足（放送の日時など） */
  meta: string;
  /** メタの下に並べるバッジ */
  badges: ReactNode;
  /** 薄く表示するか（条件に当てはまらない番組） */
  dim: boolean;
  /** 開いたとき先頭へスクロールするか */
  scroll?: boolean;
  /** カードの下に置くもの */
  after?: ReactNode;
}) {
  return (
    <li className={`flex min-w-0 flex-col gap-2 ${dim ? 'opacity-60' : ''}`}>
      <Link href={href} scroll={scroll} className="flex flex-col gap-1.5 text-text! no-underline">
        <ProgramArt
          mediaId={art.mediaId}
          hasThumbnail={art.hasThumbnail}
          tone={art.tone}
          label={art.label}
        >
          <span className="absolute top-2 left-2 rounded-control bg-video-scrim px-2 py-0.5 text-badge font-bold text-on-video">
            {channelName}
          </span>
          <span className="absolute right-2 bottom-2 rounded-badge bg-video-scrim px-1.5 text-badge text-on-video">
            {formatDuration(durationMs)}
          </span>
          {progress === null ? null : (
            <span
              className="absolute right-0 bottom-0 left-0 h-[var(--size-bar)] bg-[color:var(--color-video-overlay)]"
              role="img"
              aria-label={progressBarLabel(progress)}
            >
              <span
                className="block h-full bg-[color:var(--color-bar-played)]"
                style={{ width: `${watchPercent(progress.ratio)}%` }}
              />
            </span>
          )}
          {overlay !== null ? (
            <span className="absolute inset-0 flex items-center justify-center gap-2 bg-scrim text-small font-bold text-on-video">
              {overlay === 'recording' ? RECORDING_OVERLAY_LABEL : PROCESSING_LABEL}
            </span>
          ) : null}
        </ProgramArt>
        <span className="line-clamp-2 text-body-size leading-snug font-bold">{title}</span>
        <span className="text-caption text-sub">{meta}</span>
        <span className="flex flex-wrap gap-1">{badges}</span>
      </Link>
      {after}
    </li>
  );
}
