/**
 * 作ったロゴの確認の表示。ロゴの画像、録画ごとのロゴが映っていた割合と判定、見つかったCMの区間を出す。
 *
 * @see docs/design/cm-detection.md §4.4
 * @see docs/design/cm-detection.md §4.15
 * @module
 */
'use client';

import { useState } from 'react';
import type { CmLogoDetail, CmSkipRecording } from '../../../lib/cm-skip';
import {
  checkVerdict,
  isAbsentCheck,
  logoFileUrl,
  recordingKey,
  recordingOf,
  segmentBars,
  totalSegmentMs,
  verdictTone,
} from '../../../lib/cm-skip-flow';
import {
  ABSENT_CHECK_TEXT,
  CHECK_FAILED_TEXT,
  NO_SWAP_CANDIDATES_TEXT,
  SWAP_CHECK_ARIA,
  SWAP_CHECK_CLOSE_LABEL,
  SWAP_CHECK_LABEL,
  SWAP_CHECK_NOTE,
  SWAP_CHECK_USE_LABEL,
  IMPORTED_FROM_LABEL,
  IMPORT_PICTURE_ALT,
  IMPORT_SOURCE_TAG,
  CM_LEGEND,
  LOGO_PICTURE_ALT,
  LOGO_PICTURE_NOTE,
  LOGO_PICTURE_TITLE,
  NO_CM_FOUND_TEXT,
  RATE_LABEL,
  RESULTS_TITLE,
  SEGMENTS_LABEL,
  SOURCE_TAG,
  THUMB_IN_CAPTION,
  THUMB_OUT_CAPTION,
  VERDICT_LABELS,
  matchRateText,
  moreSegmentsText,
  positionText,
  segmentSummary,
  segmentText,
  importedFromText,
  thresholdNote,
} from '../../../lib/cm-skip-messages';
import { formatStart } from '../../../lib/format';
import shared from '../Settings.module.css';
import styles from './CmSkip.module.css';
import { LogoDataPicture } from './LogoPicture';
import { LogoRecordingPicker } from './LogoRecordingPicker';

type Check = CmLogoDetail['checks'][number];

/**
 * 「ほかの録画で確かめる」の設定。結果の確認のときに渡す。
 *
 * @see docs/design/cm-detection.md §4.19
 */
export interface CheckSwap {
  /** 代わりに確かめられる録画（使いたい順） */
  candidates: readonly CmSkipRecording[];
  /** `true`のあいだは入れ替えを押せない */
  disabled: boolean;
  /** from：入れ替える確かめの録画の番号（録画の番号のない古い項目は入れ替えられない） */
  onSwap: (from: number, to: CmSkipRecording) => void;
}

/**
 * 確かめの1本を見分けるキーを返す（録画のID。古い項目は記録のID）。
 *
 * @param check 確かめの1本
 * @returns 一覧のキーに使う文字列
 */
const checkKey = (check: Check): string =>
  check.recordingId === undefined
    ? `${check.recorder ?? ''}:${check.recordId ?? ''}`
    : String(check.recordingId);

/** サムネイルを付けるセグメントの数（encoderが作るのは最初の10セグメントまで） */
const THUMB_SEGMENTS = 10;

/**
 * 作ったロゴの確認を表示する。ロゴの画像、録画ごとのロゴが映っていた割合と判定、
 * 見つかったCMの区間（バー・一覧・サムネイル）を出す。ロゴを作る手順の結果の確認で使用する。
 */
export function LogoCheckView({
  logo,
  recordings,
  showThreshold = true,
  swap = null,
}: {
  /** 確認するロゴ */
  logo: Pick<CmLogoDetail, 'id' | 'scan' | 'checks'> & { imported?: CmLogoDetail['imported'] };
  /** 録画の名前を引くための録画の一覧 */
  recordings: readonly CmSkipRecording[];
  /** `false`のとき、判定のしきい値の注記を出さない（既定は`true`） */
  showThreshold?: boolean;
  /** 「ほかの録画で確かめる」の設定。出さないときは`null`または省略 */
  swap?: CheckSwap | null;
}) {
  const imported = logo.imported ?? null;
  return (
    <div className={styles.resultGrid}>
      <div className={styles.logoPicture}>
        <span className={styles.stepTitle}>{LOGO_PICTURE_TITLE}</span>
        {logo.scan !== null ? (
          // eslint-disable-next-line @next/next/no-img-element -- 認証つきの口から配る画像
          <img
            className={styles.logoImage}
            src={logoFileUrl(logo.id, logo.scan.preview)}
            alt={LOGO_PICTURE_ALT}
          />
        ) : imported !== null ? (
          <LogoDataPicture logoId={logo.id} alt={IMPORT_PICTURE_ALT} />
        ) : null}
        <p className={shared.cardNote}>{LOGO_PICTURE_NOTE}</p>
        {imported === null ? null : (
          <dl className={shared.facts}>
            <div className={shared.fact}>
              <dt>{IMPORTED_FROM_LABEL}</dt>
              <dd className={styles.breakAnywhere}>
                {importedFromText(imported.fileName, imported.kind)}
              </dd>
            </div>
          </dl>
        )}
      </div>
      <div className={styles.checks}>
        <span className={styles.stepTitle}>{RESULTS_TITLE}</span>
        {logo.checks.map((check, index) => (
          <CheckItem
            key={checkKey(check)}
            logoId={logo.id}
            check={check}
            recordings={recordings}
            open={index === 0}
            sourceTag={imported === null ? SOURCE_TAG : IMPORT_SOURCE_TAG}
            swap={check.source || check.recordingId === undefined ? null : swap}
          />
        ))}
        {showThreshold ? <p className={shared.cardNote}>{thresholdNote()}</p> : null}
      </div>
    </div>
  );
}

/** 確かめの1本（録画の名前、ロゴが映っていた割合、判定、CMの区間）を表示する */
function CheckItem({
  logoId,
  check,
  recordings,
  open,
  sourceTag,
  swap,
}: {
  /** ロゴのID */
  logoId: number;
  /** 表示する確かめの1本 */
  check: Check;
  /** 録画の名前を引くための録画の一覧 */
  recordings: readonly CmSkipRecording[];
  /** `true`のときセグメントの詳細を開いて表示する */
  open: boolean;
  /** 確かめの由来を示すタグの文字 */
  sourceTag: string;
  /** 「ほかの録画で確かめる」の設定。出さないときは`null` */
  swap: CheckSwap | null;
}) {
  const recording = recordingOf(check, recordings);
  const verdict = checkVerdict(check);
  const absent = isAbsentCheck(check);
  const tone = verdictTone(verdict);
  const title = recording.name ?? formatStart(recording.startAt);
  return (
    <article className={styles.check}>
      <div className={styles.checkHead}>
        <span className={styles.checkName}>{title}</span>
        {recording.name === null ? null : (
          <span className={shared.muted}>{formatStart(recording.startAt)}</span>
        )}
        {check.source ? <span className={shared.tag}>{sourceTag}</span> : null}
      </div>
      {check.error !== undefined ? (
        <p className={shared.notice} data-tone="warn">
          {CHECK_FAILED_TEXT}
        </p>
      ) : absent ? (
        <>
          <div className={styles.checkRate}>
            <span className={shared.muted}>{RATE_LABEL}</span>
            <span className={styles.rateValue}>{matchRateText(check.matchRate)}</span>
          </div>
          <p className={shared.notice}>{ABSENT_CHECK_TEXT}</p>
        </>
      ) : (
        <>
          <div className={styles.checkRate}>
            <span className={shared.muted}>{RATE_LABEL}</span>
            <span className={styles.rateValue}>{matchRateText(check.matchRate)}</span>
            {verdict === null || tone === null ? null : (
              <span className={styles.verdictTag} data-tone={tone}>
                {VERDICT_LABELS[verdict]}
              </span>
            )}
          </div>
          <SegmentBar segments={check.segments} durationMs={check.durationMs} />
          {check.segments.length === 0 ? (
            <p className={shared.cardNote}>{NO_CM_FOUND_TEXT}</p>
          ) : (
            <details className={shared.details} open={open}>
              <summary className={shared.summary}>
                {segmentSummary(check.segments.length, totalSegmentMs(check.segments))}
              </summary>
              <div className={shared.detailsBody}>
                <ul className={styles.segments} aria-label={SEGMENTS_LABEL}>
                  {check.segments.slice(0, THUMB_SEGMENTS).map((segment) => (
                    <li key={segment.startMs} className={styles.segment}>
                      <span className={styles.segmentTime}>
                        {segmentText(segment.startMs, segment.endMs)}
                      </span>
                      <span className={styles.thumbs}>
                        {segment.thumbs.map((name, i) => (
                          <span key={name} className={styles.thumb}>
                            {/* eslint-disable-next-line @next/next/no-img-element -- 認証つきの口から配る画像 */}
                            <img src={logoFileUrl(logoId, name)} alt="" loading="lazy" />
                            {i === 0 ? THUMB_IN_CAPTION : THUMB_OUT_CAPTION}
                          </span>
                        ))}
                      </span>
                    </li>
                  ))}
                </ul>
                {check.segments.length > THUMB_SEGMENTS ? (
                  <p className={shared.cardNote}>
                    {moreSegmentsText(check.segments.length - THUMB_SEGMENTS)}
                  </p>
                ) : null}
              </div>
            </details>
          )}
        </>
      )}
      {swap === null ? null : <SwapCheck check={check} swap={swap} />}
    </article>
  );
}

/**
 * 確かめの1本を、選んだ録画に入れ替えて確かめ直す操作を表示する。押すと代わりの録画の一覧を開く。
 *
 * @see docs/design/cm-detection.md §4.19
 */
function SwapCheck({
  check,
  swap,
}: {
  /** 入れ替える確かめの1本 */
  check: Check;
  /** 入れ替えの設定 */
  swap: CheckSwap;
}) {
  const [open, setOpen] = useState(false);
  const first = swap.candidates[0];
  const [picked, setPicked] = useState<string | null>(
    first === undefined ? null : recordingKey(first),
  );
  if (!open) {
    return (
      <div className={shared.actions}>
        <button
          type="button"
          className={shared.button}
          disabled={swap.disabled}
          onClick={() => {
            setOpen(true);
          }}
        >
          {SWAP_CHECK_LABEL}
        </button>
      </div>
    );
  }
  const chosen = swap.candidates.find((r) => recordingKey(r) === picked);
  return (
    <div className={styles.swap} role="group" aria-label={SWAP_CHECK_ARIA}>
      {swap.candidates.length === 0 ? (
        <p className={shared.notice}>{NO_SWAP_CANDIDATES_TEXT}</p>
      ) : (
        <LogoRecordingPicker
          recordings={swap.candidates}
          selected={picked}
          onSelect={setPicked}
          disabled={swap.disabled}
          note={SWAP_CHECK_NOTE}
          name={`cm-logo-swap-${checkKey(check)}`}
          ariaLabel={SWAP_CHECK_ARIA}
        />
      )}
      <div className={shared.actions}>
        {chosen === undefined ? null : (
          <button
            type="button"
            className={`${shared.button} ${shared.primary}`}
            disabled={swap.disabled}
            onClick={() => {
              if (check.recordingId !== undefined) swap.onSwap(check.recordingId, chosen);
            }}
          >
            {SWAP_CHECK_USE_LABEL}
          </button>
        )}
        <button
          type="button"
          className={shared.button}
          onClick={() => {
            setOpen(false);
          }}
        >
          {SWAP_CHECK_CLOSE_LABEL}
        </button>
      </div>
    </div>
  );
}

/** 録画全体のバーにCMの区間を塗って表示する（シークバーと同じ色）。 */
export function SegmentBar({
  segments,
  durationMs,
}: {
  /** CMの区間（録画の先頭からのミリ秒） */
  segments: readonly { startMs: number; endMs: number }[];
  /** 録画の長さ（ミリ秒） */
  durationMs: number;
}) {
  const bars = segmentBars(segments, durationMs);
  return (
    <div>
      <div
        className={styles.bar}
        role="img"
        aria-label={segmentSummary(segments.length, totalSegmentMs(segments))}
      >
        {bars.map((bar) => (
          <span
            key={bar.left}
            className={styles.barSegment}
            style={{ left: `${bar.left}%`, width: `${bar.width}%` }}
          />
        ))}
      </div>
      <div className={styles.barLegend}>
        <span>
          <span className={styles.legendMark} aria-hidden="true" />
          {CM_LEGEND}
        </span>
        <span>{positionText(durationMs)}</span>
      </div>
    </div>
  );
}
