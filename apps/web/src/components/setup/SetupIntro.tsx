/**
 * 初期設定ウィザードとイマーシブモードの始まりの演出（アイコン、名前、キャッチフレーズ）と、その進み方のフック。
 *
 * 演出を見たことはcookieに覚え、次からはサーバーが演出を描かない。
 *
 * @see docs/design/motion.md §6.1
 * @module
 */
'use client';

import { type CSSProperties, useEffect, useRef, useState } from 'react';
import {
  INTRO_NAME,
  INTRO_SKIP_HINT,
  INTRO_TAGLINE,
  type IntroPhase,
  type IntroRun,
  SETUP_INTRO_COOKIE,
  introVisible,
  isIntroSkipKey,
  runIntro,
} from '../../lib/setup-intro';
import { AppIcon } from '../AppIcon';
import styles from './SetupIntro.module.css';

/** 一度見たことを覚えるcookie（初期設定の演出が既定。イマーシブは別の名前と範囲を渡す） */
export interface IntroSeenCookie {
  /** cookieの名前 */
  name: string;
  /** cookieを送るパス */
  path: string;
}
const SETUP_SEEN: IntroSeenCookie = { name: SETUP_INTRO_COOKIE, path: '/setup' };

/**
 * 一度見たことをcookieに覚える（ブラウザを閉じるまで）。次からはサーバーが演出を描かない
 *
 * @param cookie - 覚えるcookieの名前とパス
 * @param cookie.name - cookieの名前
 * @param cookie.path - cookieを送るパス
 */
function rememberIntroSeen({ name, path }: IntroSeenCookie) {
  document.cookie = `${name}=1; path=${path}; SameSite=Lax`;
}

/**
 * 始まりの演出の進み方（docs/design/motion.md §6）。offerは最初の描画の値だけを使う
 * （演出の途中で画面を読み直しても、途中で止まらない）。Enter、Space、Escで飛ばせる
 *
 * @param offer - 演出を出すか（最初の描画の値だけを使う）
 * @param seenCookie - 見たことを覚えるcookie
 * @returns 演出の段階（phase）と、演出を飛ばす関数（skip）
 */
export function useSetupIntro(
  offer: boolean,
  seenCookie: IntroSeenCookie = SETUP_SEEN,
): { phase: IntroPhase; skip: () => void } {
  const [offered] = useState(offer);
  const [phase, setPhase] = useState<IntroPhase>(offered ? 'playing' : 'off');
  const run = useRef<IntroRun | null>(null);

  useEffect(() => {
    if (!offered) return;
    rememberIntroSeen(seenCookie);
    const onKey = (event: KeyboardEvent) => {
      if (!isIntroSkipKey(event.key)) return;
      event.preventDefault();
      run.current?.skip();
    };
    const current = runIntro({
      reducedMotion: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      onPhase: (next) => {
        // 終わったあとは、キーをウィザードに返す
        if (!introVisible(next)) window.removeEventListener('keydown', onKey);
        setPhase(next);
      },
    });
    run.current = current;
    window.addEventListener('keydown', onKey);
    return () => {
      current.stop();
      window.removeEventListener('keydown', onKey);
    };
  }, [offered, seenCookie]);

  return {
    phase,
    skip: () => {
      run.current?.skip();
    },
  };
}

/** 後ろに流すタイルの1列ぶんの幅（タイル96 ＋ 間隔10）と、縦に繰り返す高さ。READMEの見出しの画像のタイルと同じ大きさ */
const COLUMN = 106;
const PERIOD = 360;
/** タイルの色（番組表のジャンルの色。見出しの画像と同じ7色） */
const GENRES = ['news', 'sports', 'music-movie', 'variety', 'info', 'drama', 'anime'] as const;
/** 列ごとの、最初のタイルの位置とタイルの高さ（間隔10を足した合計がPERIODになる） */
const COLUMNS: readonly { top: number; heights: readonly number[] }[] = [
  { top: -30, heights: [60, 110, 80, 70] },
  { top: -70, heights: [130, 50, 100, 40] },
  { top: -10, heights: [40, 80, 60, 100, 30] },
  { top: -90, heights: [90, 120, 50, 60] },
  { top: -40, heights: [50, 70, 120, 80] },
  { top: -60, heights: [110, 80, 90, 40] },
];
/** 繰り返しの1枚ぶんのタイル。上下にはみ出すタイルは、反対側にも置いてつなぐ */
const TILES = COLUMNS.flatMap((column, c) => {
  let y = column.top;
  return column.heights.flatMap((height, i) => {
    const genre = GENRES[(c * 3 + i) % GENRES.length] ?? 'news';
    const tile = { x: c * COLUMN, y, height, genre };
    y += height + 10;
    return [tile, { ...tile, y: tile.y + PERIOD }];
  });
});

/**
 * 始まりの演出：後ろに番組表のような淡い色のタイルがゆっくり上へ流れ、アイコン、名前、キャッチフレーズが順に現れて、
 * 1ページ目へつなぐ。色とタイルはREADMEの見出しの画像（docs/images/readme-header.svg）と同じ。
 * 飾りなので読み上げない（aria-hidden）。押すと飛ばす
 */
export function SetupIntro({
  phase,
  onSkip,
  variant = 'setup',
}: {
  /** 演出の進み具合。出さない状態なら何も描かない */
  phase: IntroPhase;
  /** 演出を押したときに、飛ばすために呼ぶ */
  onSkip: () => void;
  /** immersive：名前を1文字ずつ出し、消えるとき少し拡大してぼかす（docs/design/immersive-mode.md §3.2） */
  variant?: 'setup' | 'immersive';
}) {
  if (!introVisible(phase)) return null;
  return (
    <div
      className={styles.intro}
      data-phase={phase}
      data-variant={variant}
      aria-hidden="true"
      onClick={onSkip}
    >
      <svg className={styles.tiles} focusable="false">
        <defs>
          <pattern
            id="setup-intro-tiles"
            width={COLUMN * COLUMNS.length}
            height={PERIOD}
            patternUnits="userSpaceOnUse"
          >
            {TILES.map((tile) => (
              <rect
                key={`${tile.x}-${tile.y}`}
                x={tile.x}
                y={tile.y}
                width={COLUMN - 10}
                height={tile.height}
                rx={8}
                style={{ fill: `var(--genre-${tile.genre})` }}
              />
            ))}
          </pattern>
        </defs>
        <rect width="100%" height="100%" fill="url(#setup-intro-tiles)" />
      </svg>
      <div className={styles.lockup}>
        <AppIcon className={styles.icon} />
        <div className={styles.words}>
          <span className={styles.name}>
            {variant === 'immersive'
              ? Array.from(INTRO_NAME).map((letter, index) => (
                  <span
                    key={`${letter}-${index}`}
                    className={styles.letter}
                    style={{ '--letter': index } as CSSProperties}
                  >
                    {letter}
                  </span>
                ))
              : INTRO_NAME}
          </span>
          <span className={styles.tagline}>{INTRO_TAGLINE}</span>
        </div>
      </div>
      <span className={styles.hint}>{INTRO_SKIP_HINT}</span>
    </div>
  );
}
