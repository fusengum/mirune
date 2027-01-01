/**
 * 設定の「結果のバー」。
 *
 * 設定の結果（文、目盛り、台数の文、案内）を画面の上に貼り付けて表示する。
 *
 * @see docs/design/settings-rethink.md §3
 * @module
 */

'use client';

import { type ReactNode, useLayoutEffect, useRef } from 'react';
import {
  type BandNotice,
  type ResultBand,
  RESULT_LABEL,
  beforeText,
} from '../../lib/settings-summary';
import styles from './ResultBanner.module.css';
import shared from './Settings.module.css';

/** バーの高さを、表の見出し（貼り付く）が避けるためのCSS変数。バーが出ているあいだだけ、ページのルートに置く */
const HEIGHT_VAR = '--result-band-h';

/** 案内（容量や台数が足りない文、反映の文）を表示する。toneごとの色は、設定の共通の案内（notice）と同じ */
function Notices({ notices }: { notices: readonly BandNotice[] }) {
  return (
    <>
      {notices.map((notice, index) => (
        <p
          key={`${notice.tone}-${index}`}
          className={shared.notice}
          data-tone={notice.tone}
          role={notice.tone === 'danger' ? 'alert' : 'status'}
        >
          {notice.text}
        </p>
      ))}
    </>
  );
}

/**
 * この設定の結果のバーを表示する。文、録画先と保存先の目盛り、台数の文、案内、変更前の文。
 * PCは上に貼り付く。スマホで貼り付くのは文と目盛りのみで、案内は保存のボタンの上（ResultNotices）に出す。
 */
export function ResultBanner({
  band,
  label = RESULT_LABEL,
  header,
  aside,
  footer,
  sticky = true,
}: {
  /** 表示する結果 */
  band: ResultBand;
  /** バーの名前（読み上げに使う）。既定は「この設定の結果」 */
  label?: string;
  /** 文の上の行（概要の状態のマーカーなど） */
  header?: ReactNode;
  /** 「現在の設定」などの見出しの右に置くもの（概要の「全録のしくみ」） */
  aside?: ReactNode;
  /** バーの末尾（概要の補足の文など） */
  footer?: ReactNode;
  /** falseなら貼り付かず、スマホでも全部を出す（概要の画面） */
  sticky?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!sticky || element === null) return;
    const root = document.documentElement;
    const update = () => {
      root.style.setProperty(HEIGHT_VAR, `${element.offsetHeight}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      observer.disconnect();
      root.style.removeProperty(HEIGHT_VAR);
    };
  }, [sticky]);

  const section = (
    <section
      className={`${styles.band}${sticky ? '' : ` ${styles.static}`}`}
      aria-label={label}
      aria-live="polite"
    >
      {header}
      {aside === undefined ? (
        <div className={styles.label}>{label}</div>
      ) : (
        <div className={styles.labelRow}>
          <div className={styles.label}>{label}</div>
          {aside}
        </div>
      )}
      <p className={styles.text}>{band.text}</p>
      {band.meters.length === 0 ? null : (
        <div className={styles.meters}>
          {band.meters.map((meter) => (
            <div key={meter.label} className={styles.meter} data-over={meter.over ? '' : undefined}>
              <div className={styles.meterHead}>
                <span>{meter.label}</span>
                <b>{meter.text}</b>
              </div>
              <div className={styles.meterBar}>
                <i
                  style={{
                    width: `${meter.capBytes > 0 ? Math.min(100, (meter.usedBytes / meter.capBytes) * 100) : 100}%`,
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
      {band.tunerText === null ? null : <p className={styles.sub}>{band.tunerText}</p>}
      <div className={styles.notices}>
        <Notices notices={band.notices} />
      </div>
      {band.before === null ? null : <p className={styles.before}>{beforeText(band.before)}</p>}
      {footer}
    </section>
  );
  if (!sticky) return section;
  // 貼り付く帯は、ページの地の色の台に載せて貼り付ける。帯の上のすき間と角の丸みの外側に、下へ送った本文が見えないようにする
  return (
    <div ref={ref} className={styles.stick}>
      {section}
    </div>
  );
}

/** スマホで、貼り付くバーから外した案内を、保存のボタンの上に表示する（PCでは隠す） */
export function ResultNotices({
  notices,
}: {
  /** 表示する案内 */
  notices: readonly BandNotice[];
}) {
  if (notices.length === 0) return null;
  return (
    <div className={styles.phoneNotices}>
      <Notices notices={notices} />
    </div>
  );
}
