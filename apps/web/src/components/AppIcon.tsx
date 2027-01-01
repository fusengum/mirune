/**
 * Miruneのアイコン（番組表のバーで組んだM）。
 *
 * @module
 */

import { ICON_BACKGROUND, ICON_BAR_RADIUS, ICON_BARS, ICON_CORNER, ICON_GRID } from '../lib/pwa';

/**
 * Miruneのアイコン（番組表のバーで組んだM）。ヘッダー、始まりの演出、PNGのアイコン（app/icons/[file]）が同じ絵を使う。
 * 色はテーマに合わせない（アプリのマークなので、どこでも同じ色）。飾りなので読み上げない
 */
export function AppIcon({
  size,
  className,
  rounded = true,
}: {
  /** 幅と高さ（px）。なければ親の大きさに合わせる */
  size?: number | undefined;
  /** 置く場所に合わせた大きさや位置の調整 */
  className?: string | undefined;
  /** false＝端まで塗る（maskable・iPhone用のPNG） */
  rounded?: boolean;
}) {
  return (
    <svg
      viewBox={`0 0 ${ICON_GRID} ${ICON_GRID}`}
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <rect
        width={ICON_GRID}
        height={ICON_GRID}
        rx={rounded ? ICON_CORNER : 0}
        fill={ICON_BACKGROUND}
      />
      {ICON_BARS.map((bar) => (
        <rect key={`${bar.x}-${bar.y}`} {...bar} rx={ICON_BAR_RADIUS} />
      ))}
    </svg>
  );
}
