/**
 * 再生画面の操作部のアイコン（SVG）。色はcurrentColor、大きさはCSS（`--size-icon`）で決める。
 * `PlayerControls`・`PlayerMenu`・各種のオーバーレイが使用する。
 *
 * @module
 */
import type { SVGProps } from 'react';

const base: SVGProps<SVGSVGElement> = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
  focusable: false,
};

/** 再生（右向きの三角） */
export const PlayIcon = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <path d="M7 4.5v15l12-7.5z" />
  </svg>
);

/** 一時停止（縦の2本線） */
export const PauseIcon = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <rect x="6" y="4.5" width="4" height="15" rx="1" />
    <rect x="14" y="4.5" width="4" height="15" rx="1" />
  </svg>
);

/** 30秒戻る（左回りの矢印に30） */
export const Back30Icon = () => (
  <svg {...base}>
    <path d="M4 12a8 8 0 1 0 2.6-5.9" />
    <path d="M3.5 3.5v4.5H8" />
    <text
      x="12"
      y="15.5"
      textAnchor="middle"
      fontSize="8"
      fontWeight="700"
      fill="currentColor"
      stroke="none"
      fontFamily="inherit"
    >
      30
    </text>
  </svg>
);

/** 30秒進む（右回りの矢印に30） */
export const Forward30Icon = () => (
  <svg {...base}>
    <path d="M20 12a8 8 0 1 1-2.6-5.9" />
    <path d="M20.5 3.5v4.5H16" />
    <text
      x="12"
      y="15.5"
      textAnchor="middle"
      fontSize="8"
      fontWeight="700"
      fill="currentColor"
      stroke="none"
      fontFamily="inherit"
    >
      30
    </text>
  </svg>
);

/** 音量（スピーカー） */
export const VolumeIcon = () => (
  <svg {...base}>
    <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" fill="currentColor" />
    <path d="M15.5 8.5a5 5 0 0 1 0 7" />
    <path d="M18.5 6a9 9 0 0 1 0 12" />
  </svg>
);

/** 消音（×を付けたスピーカー） */
export const MutedIcon = () => (
  <svg {...base}>
    <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" fill="currentColor" />
    <path d="M16 9.5l5 5M21 9.5l-5 5" />
  </svg>
);

/** 全画面にする（外へ向かう角） */
export const EnterFullscreenIcon = () => (
  <svg {...base}>
    <path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" />
  </svg>
);

/** 全画面を終える（内へ向かう角） */
export const ExitFullscreenIcon = () => (
  <svg {...base}>
    <path d="M9 4v5H4M15 9V4M20 9h-5M4 15h5v5M15 20v-5h5" />
  </svg>
);

/** その他（横に並んだ3つの点）。狭い画面で、並べきれない選択をまとめるボタン */
export const MoreIcon = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <circle cx="5" cy="12" r="2.2" />
    <circle cx="12" cy="12" r="2.2" />
    <circle cx="19" cy="12" r="2.2" />
  </svg>
);

/** 戻るアイコン（左向きの三角2つ）。ダブルタップで戻ったときの表示 */
export const SkipBackIcon = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <path d="M11.5 6v12L3 12z" />
    <path d="M21 6v12l-8.5-6z" />
  </svg>
);

/** 進むアイコン（右向きの三角2つ）。ダブルタップで進んだときの表示 */
export const SkipForwardIcon = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <path d="M3 6v12l8.5-6z" />
    <path d="M12.5 6v12L21 12z" />
  </svg>
);

/** CMをスキップ（右向きの三角と縦の線。区間の終わりへ移る） */
export const CmSkipIcon = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <path d="M5 5.5v13l10-6.5z" />
    <rect x="16.5" y="5.5" width="2.5" height="13" rx="1" />
  </svg>
);

/**
 * 前のチャプター（縦の線と左向きの三角2つ。レコーダーのリモコンの記号）。
 * 「スキップ」（三角1つと縦の線）と見分けられるよう、三角を2つにする
 */
export const PrevChapterIcon = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <rect x="3" y="6" width="2.5" height="12" rx="1" />
    <path d="M13.5 6v12L6 12z" />
    <path d="M21 6v12l-7.5-6z" />
  </svg>
);

/** 次のチャプター（右向きの三角2つと縦の線） */
export const NextChapterIcon = () => (
  <svg {...base} fill="currentColor" stroke="none">
    <path d="M3 6v12l7.5-6z" />
    <path d="M10.5 6v12L18 12z" />
    <rect x="18.5" y="6" width="2.5" height="12" rx="1" />
  </svg>
);

/** チェックの箱（「CMを自動でとばす」）。オンのときは操作の青で塗り、白いチェックを描く */
export const CheckBoxIcon = ({
  checked,
}: {
  /** オンか。オンのときは塗りつぶしてチェックを描く */
  checked: boolean;
}) => (
  <svg {...base}>
    {checked ? (
      <>
        <rect
          x="3.5"
          y="3.5"
          width="17"
          height="17"
          rx="3"
          fill="var(--color-action)"
          stroke="var(--color-action)"
        />
        <path d="M7.5 12.5l3 3 6-6.5" stroke="var(--color-on-action)" strokeWidth={2.5} />
      </>
    ) : (
      <rect x="3.5" y="3.5" width="17" height="17" rx="3" />
    )}
  </svg>
);

/** 回り続けるスピナー（準備中・読み込み中） */
export const SpinnerIcon = () => (
  <svg {...base} strokeWidth={2.5}>
    <path d="M12 3a9 9 0 1 1-6.4 2.6" />
  </svg>
);

/** キャプチャ（カメラ） */
export const CameraIcon = () => (
  <svg {...base}>
    <path d="M4 8h3l1.5-2.5h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z" />
    <circle cx="12" cy="13.5" r="3.5" />
  </svg>
);
