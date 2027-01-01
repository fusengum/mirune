/**
 * イマーシブのホームの看板（`HeroCarousel`）。
 *
 * @see docs/design/immersive-mode.md §15
 * @module
 */

'use client';

import Link from 'next/link';
import {
  type CSSProperties,
  type FocusEvent,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { HERO_PAUSE_LABEL, HERO_RESUME_LABEL, heroDotLabel } from '../../lib/home-messages';
import type { HomeHero } from '../../lib/immersive-home';
import { PlayNow } from '../PlayNow';
import { thumbnailUrl } from '../Thumbnail';
import styles from './ImmersiveHome.module.css';

/** 次の番組に切り替えるまでの時間 */
const INTERVAL_MS = 8000;
/** 横にこれだけ動かしたら、前後の番組に送る（スマホのスワイプ） */
const SWIPE_PX = 50;
/** 順に現れる動きの順番（最大9。docs/design/immersive-mode.md §1） */
const STAGGER_MAX = 9;
const stagger = (index: number): CSSProperties =>
  ({ '--i': Math.min(index, STAGGER_MAX) }) as CSSProperties;

function Slide({ hero, active }: { hero: HomeHero; active: boolean }) {
  const { card } = hero;
  return (
    <div
      className={styles.heroSlide}
      data-active={active ? '' : undefined}
      aria-hidden={!active}
      inert={!active}
    >
      <div className={styles.heroArt} aria-hidden="true" data-tone={card.tone}>
        {card.hasThumbnail ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumbnailUrl(card.mediaId)} alt="" decoding="async" />
        ) : null}
      </div>
      <div className={styles.heroShade} aria-hidden="true" />
      <div className={styles.heroBody}>
        <p className={styles.heroMark} style={stagger(1)}>
          <span className={styles.heroBadge}>{hero.mark}</span>
          <span>{hero.reason}</span>
        </p>
        <h1 className={styles.heroTitle} style={stagger(2)}>
          {card.title}
        </h1>
        <p className={styles.heroMeta} style={stagger(3)}>
          {hero.meta}
        </p>
        {hero.description === null ? null : (
          <p className={styles.heroDesc} style={stagger(4)}>
            {hero.description}
          </p>
        )}
        <div className={styles.heroActions} style={stagger(5)}>
          <PlayNow programId={card.programId}>
            <Link href={card.playHref} className={`${styles.heroButton} ${styles.heroPlay}`}>
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M7 4.5v15l13-7.5z" />
              </svg>
              再生する
            </Link>
          </PlayNow>
          <Link href={card.href} className={`${styles.heroButton} ${styles.heroInfo}`}>
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M12 11v6M12 7.5v.01" />
            </svg>
            詳細
          </Link>
        </div>
      </div>
    </div>
  );
}

/**
 * 動きを減らす設定と、タブが隠れているか（どちらのときも自動では切り替えない）。
 *
 * @returns 自動で切り替えずに止めておくときtrue
 */
function useStill(): boolean {
  const [reduced, setReduced] = useState(false);
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onMotion = () => {
      setReduced(query.matches);
    };
    const onVisibility = () => {
      setHidden(document.hidden);
    };
    onMotion();
    onVisibility();
    query.addEventListener('change', onMotion);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      query.removeEventListener('change', onMotion);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  return reduced || hidden;
}

/**
 * イマーシブのホームの看板。おすすめの上位を8秒ごとに重ねて切り替える。
 * 点で選択でき、一時停止できる。ポインターを重ねている間とキーボードで中を選択している間、動きを減らす設定、
 * タブが隠れている間は止める。スマホは横のスワイプでも送る。1本なら切り替えの操作を出さない
 */
export function HeroCarousel({
  heroes,
}: {
  /** 切り替えて見せる番組。先頭から順に出す */
  heroes: readonly HomeHero[];
}) {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const still = useStill();
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const count = heroes.length;
  const running = count > 1 && !paused && !hovered && !focused && !still;

  // 手で送ったときも、その時点から8秒を数え直す（indexが変わるたびに張り直す）
  useEffect(() => {
    if (!running) return undefined;
    const timer = window.setTimeout(() => {
      setIndex((i) => (i + 1) % count);
    }, INTERVAL_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [running, index, count]);

  const go = (step: number) => {
    setIndex((i) => (i + step + count) % count);
  };

  const onPointerDown = (e: PointerEvent) => {
    swipe.current = e.pointerType === 'mouse' ? null : { x: e.clientX, y: e.clientY };
  };
  const onPointerUp = (e: PointerEvent) => {
    const start = swipe.current;
    swipe.current = null;
    if (start === null || count < 2) return;
    const dx = e.clientX - start.x;
    if (Math.abs(dx) >= SWIPE_PX && Math.abs(dx) > Math.abs(e.clientY - start.y)) {
      go(dx < 0 ? 1 : -1);
    }
  };
  // マウスで点を押したときの選択では止めない（キーボードで選択している間だけ止める）
  const onFocus = (e: FocusEvent) => {
    if (e.target instanceof Element && e.target.matches(':focus-visible')) setFocused(true);
  };
  const onBlur = (e: FocusEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
  };

  const first = heroes[0];
  if (first === undefined) return null;
  return (
    <section
      className={styles.hero}
      aria-label={first.mark === 'おすすめ' ? 'おすすめの番組' : first.mark}
      aria-roledescription={count > 1 ? 'カルーセル' : undefined}
      data-carousel={count > 1 ? '' : undefined}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse') setHovered(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') setHovered(false);
      }}
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={() => (swipe.current = null)}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      <div className={styles.heroSlides} aria-live={running ? 'off' : 'polite'}>
        {heroes.map((hero, i) => (
          <Slide key={hero.card.programId} hero={hero} active={i === index} />
        ))}
      </div>
      {count > 1 ? (
        <div className={styles.heroControls}>
          <button
            type="button"
            className={styles.heroPause}
            aria-label={paused ? HERO_RESUME_LABEL : HERO_PAUSE_LABEL}
            title={paused ? HERO_RESUME_LABEL : HERO_PAUSE_LABEL}
            onClick={() => {
              setPaused((p) => !p);
            }}
          >
            {paused ? (
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M7 4.5v15l13-7.5z" />
              </svg>
            ) : (
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M6 4h4v16H6zM14 4h4v16h-4z" />
              </svg>
            )}
          </button>
          {heroes.map((hero, i) => (
            <button
              key={hero.card.programId}
              type="button"
              className={styles.heroDot}
              aria-label={heroDotLabel(i + 1, count)}
              aria-current={i === index ? 'true' : undefined}
              onClick={() => {
                setIndex(i);
              }}
            >
              <span aria-hidden="true" />
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
