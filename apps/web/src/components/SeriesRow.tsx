/**
 * おすすめの「よく見る」の段のシリーズの行。押すとそのシリーズの回の一覧のシートを開く。
 * `GET /api/recommendations/series`と`PUT・DELETE /api/programs/{id}/always-keep`を呼ぶ。
 *
 * @see docs/design/recommendations.md §9.1
 * @module
 */
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { SeriesSheet } from '../lib/recommendations';
import {
  GAP,
  SERIES_ALL_WATCHED,
  SERIES_LOAD_FAILED,
  episodeCount,
  resumeLabel,
  seriesSheetLead,
} from '../lib/recommend-messages';
import { ALWAYS_KEEP_OFF, ALWAYS_KEEP_ON, alwaysKeepMessageFor } from '../lib/series-messages';
import { RecommendSheet } from './RecommendSheet';
import { RowMenu } from './RowMenu';
import { Thumbnail } from './Thumbnail';
import styles from './Recommend.module.css';

/** 日付のJSON（Dateは文字列で届く）を読み戻した、回の一覧のシートの中身 */
type SheetData = Omit<SeriesSheet, 'episodes'> & {
  episodes: (Omit<SeriesSheet['episodes'][number], 'startAt'> & { startAt: string })[];
};

/** シリーズの行のフォルダのアイコン */
const FolderIcon = () => (
  <svg
    className={styles.rowIcon}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </svg>
);

/**
 * 「よく見る」の段のシリーズの行。押すと、そのシリーズの再生できる回の一覧のシートを開く（docs/design/recommendations.md §9.1の2）。
 * シートの上に「続きから見る」と「毎回残す」。全録のみの回も並ぶ。行の「…」は「毎回残す」のみ（シリーズなので「残す」は出さない）。
 */
export function SeriesRow({
  seriesIds,
  name,
  meta,
  playableCount,
  targetProgramId,
  alwaysKeep,
}: {
  /** 同じシリーズとして束ねたシリーズのid */
  seriesIds: number[];
  /** シリーズ名 */
  name: string;
  /** 行に出す補足（`GAP`で区切った文） */
  meta: string;
  /** 再生できる回の数 */
  playableCount: number;
  /** 「毎回残す」を付ける番組のid */
  targetProgramId: number;
  /** 「毎回残す」が付いているか */
  alwaysKeep: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState<SheetData | null>(null);
  const [failed, setFailed] = useState(false);
  const [keepOn, setKeepOn] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keeping = keepOn ?? sheet?.alwaysKeep ?? alwaysKeep;

  const show = async () => {
    setOpen(true);
    setFailed(false);
    setKeepOn(null);
    setError(null);
    try {
      const response = await fetch(`/api/recommendations/series?ids=${seriesIds.join(',')}`);
      if (!response.ok) throw new Error('failed');
      setSheet((await response.json()) as SheetData);
    } catch {
      setFailed(true);
    }
  };

  const toggleKeep = async () => {
    setError(null);
    try {
      const response = await fetch(
        `/api/programs/${sheet?.targetProgramId ?? targetProgramId}/always-keep`,
        {
          method: keeping ? 'DELETE' : 'PUT',
        },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        setError(alwaysKeepMessageFor(body?.error));
        return;
      }
      setKeepOn(!keeping);
      router.refresh();
    } catch {
      setError(alwaysKeepMessageFor(undefined));
    }
  };

  return (
    <li className={styles.row}>
      <FolderIcon />
      <button
        type="button"
        className={styles.rowMain}
        aria-haspopup="dialog"
        onClick={() => void show()}
      >
        <span className={styles.rowTitle}>{name}</span>
        <span className={styles.rowMeta}>
          {meta.split(GAP).map((part) => (
            <span key={part}>{part}</span>
          ))}
        </span>
      </button>
      <span className={styles.count}>{episodeCount(playableCount)}</span>
      <RowMenu programId={targetProgramId} alwaysKeep={alwaysKeep} detail={false} />
      {open ? (
        <RecommendSheet
          title={name}
          onClose={() => {
            setOpen(false);
          }}
        >
          {failed ? (
            <p role="alert" className={styles.error}>
              {SERIES_LOAD_FAILED}
            </p>
          ) : sheet === null ? null : (
            <>
              <p className={styles.sheetLead}>
                {seriesSheetLead(sheet.meta, sheet.episodes.length)}
              </p>
              <div className={styles.sheetActions}>
                {sheet.resume === null ? null : (
                  <Link
                    href={`/watch/${sheet.resume.mediaId}?via=recommend`}
                    className={`${styles.button} ${styles.buttonPrimary} ${styles.grow}`}
                  >
                    {resumeLabel(sheet.resume.title)}
                  </Link>
                )}
                <button
                  type="button"
                  className={styles.button}
                  aria-pressed={keeping}
                  onClick={() => void toggleKeep()}
                >
                  {keeping ? ALWAYS_KEEP_OFF : ALWAYS_KEEP_ON}
                </button>
              </div>
              {error === null ? null : (
                <p role="alert" className={styles.error}>
                  {error}
                </p>
              )}
              <ul className={styles.items} aria-label={name}>
                {sheet.episodes.map((episode) => (
                  <li key={episode.programId}>
                    <Link href={`/watch/${episode.mediaId}?via=recommend`} className={styles.item}>
                      <span className={styles.episodeThumb}>
                        <Thumbnail
                          mediaId={episode.mediaId}
                          hasThumbnail={episode.hasThumbnail}
                          size="small"
                          progress={episode.watch}
                        />
                      </span>
                      <span className={styles.itemText}>
                        <span className={styles.itemTitle}>{episode.title}</span>
                        <span className={styles.itemMeta}>
                          {episode.startText}
                          {episode.watch?.finished === true ? `${GAP}${SERIES_ALL_WATCHED}` : ''}
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </RecommendSheet>
      ) : null}
    </li>
  );
}
