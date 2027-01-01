/**
 * シークバーのCMの区間の表示（`CmMarks`）。
 *
 * 再生画面のシークバーで使う。区間の判定は`lib/player-cm.ts`。
 *
 * @see docs/design/cm-detection.md §4.16
 * @module
 */

import type { CmBand } from '../../lib/player-cm';
import styles from '../Player.module.css';

/**
 * シークバーのCMの区間。バーの線と同じ高さで、区間を--color-bar-cmで塗り、
 * 再生した範囲に重なる部分は--color-bar-cm-playedにする。区間の両端の切れ目は、バーの線をまとめて包む要素の
 * mask-image（lib/player-cm.tsのcmBarLayout）で入れる。つまみと読み取り用のrangeは包みの外なので切れない。
 */
export function CmMarks({
  bands,
}: {
  /** バーの幅に対する割合で表した、CMの区間 */
  bands: readonly CmBand[];
}) {
  return bands.map((band) => {
    const played = band.width > 0 ? (band.playedWidth / band.width) * 100 : 0;
    return (
      <div
        key={`${band.left}-${band.width}`}
        className={styles.cmBand}
        style={{
          left: `${band.left}%`,
          width: `${band.width}%`,
          ...(played > 0
            ? {
                backgroundImage: `linear-gradient(to right, var(--color-bar-cm-played) ${played.toFixed(3)}%, transparent ${played.toFixed(3)}%)`,
              }
            : {}),
        }}
      />
    );
  });
}
