import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INTRO_HOLD_MS,
  INTRO_LEAVE_MS,
  INTRO_REDUCED_HOLD_MS,
  INTRO_SETTLED_MS,
  INTRO_TAGLINE,
  STEP_LEAVE_MS,
  type IntroPhase,
  introHandsOff,
  introTimings,
  introVisible,
  isIntroSkipKey,
  runIntro,
  shouldOfferIntro,
  stepDirection,
  stepLeaveMs,
} from './setup-intro';

/* 初期設定ウィザードの始まりの演出：1回だけ出す判定、時間の流れ、飛ばす、動きを減らす設定 */

const HERE = dirname(fileURLToPath(import.meta.url));

describe('演出を出すかどうか', () => {
  it('最初の手順を初めて開いたときに出す', () => {
    expect(shouldOfferIntro({ step: 1, reached: 1, seen: false })).toBe(true);
  });

  it('同じブラウザで一度見たあとは出さない', () => {
    expect(shouldOfferIntro({ step: 1, reached: 1, seen: true })).toBe(false);
  });

  it('途中の手順から再開したときは出さない', () => {
    expect(shouldOfferIntro({ step: 3, reached: 3, seen: false })).toBe(false);
    expect(shouldOfferIntro({ step: 2, reached: 5, seen: false })).toBe(false);
  });

  it('先の手順まで進んでから最初の手順に戻っているときは出さない', () => {
    expect(shouldOfferIntro({ step: 1, reached: 4, seen: false })).toBe(false);
  });
});

describe('時間の流れ', () => {
  const phases: IntroPhase[] = [];
  const onPhase = (phase: IntroPhase) => {
    phases.push(phase);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    phases.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('見せ終わったら1ページ目へつなぎ、全体で2秒前後で終わる', () => {
    runIntro({ reducedMotion: false, onPhase });
    vi.advanceTimersByTime(INTRO_HOLD_MS - 1);
    expect(phases).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(phases).toEqual(['leaving']);
    vi.advanceTimersByTime(INTRO_LEAVE_MS);
    expect(phases).toEqual(['leaving', 'done']);
    expect(INTRO_HOLD_MS + INTRO_LEAVE_MS).toBeGreaterThanOrEqual(1800);
    expect(INTRO_HOLD_MS + INTRO_LEAVE_MS).toBeLessThanOrEqual(2500);
  });

  it('アイコン、名前、キャッチフレーズが出そろってから、つなぎ始める', () => {
    expect(INTRO_SETTLED_MS).toBeLessThan(INTRO_HOLD_MS);
  });

  it('飛ばすと、すぐ終わり、あとのタイマーは動かない', () => {
    const run = runIntro({ reducedMotion: false, onPhase });
    vi.advanceTimersByTime(500);
    run.skip();
    expect(phases).toEqual(['skipped']);
    vi.advanceTimersByTime(10_000);
    expect(phases).toEqual(['skipped']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('つないでいる途中で飛ばしても、1回だけ終わる', () => {
    const run = runIntro({ reducedMotion: false, onPhase });
    vi.advanceTimersByTime(INTRO_HOLD_MS + 10);
    run.skip();
    run.skip();
    vi.advanceTimersByTime(10_000);
    expect(phases).toEqual(['leaving', 'skipped']);
  });

  it('終わったあとに飛ばしても何も起きない', () => {
    const run = runIntro({ reducedMotion: false, onPhase });
    vi.advanceTimersByTime(INTRO_HOLD_MS + INTRO_LEAVE_MS);
    run.skip();
    expect(phases).toEqual(['leaving', 'done']);
  });

  it('動きを減らす設定では、短く見せてから、重ねずに1ページ目にする', () => {
    runIntro({ reducedMotion: true, onPhase });
    vi.advanceTimersByTime(INTRO_REDUCED_HOLD_MS - 1);
    expect(phases).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(phases).toEqual(['done']);
    expect(introTimings(true)).toEqual({ holdMs: INTRO_REDUCED_HOLD_MS, leaveMs: 0 });
    expect(INTRO_REDUCED_HOLD_MS).toBeLessThan(INTRO_HOLD_MS);
  });

  it('画面を離れたら、タイマーを止めて何も呼ばない', () => {
    const run = runIntro({ reducedMotion: false, onPhase });
    run.stop();
    vi.advanceTimersByTime(10_000);
    expect(phases).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('飛ばすキー', () => {
  it('Enter、Space、Escで飛ばす', () => {
    for (const key of ['Enter', ' ', 'Escape']) expect(isIntroSkipKey(key)).toBe(true);
  });

  it('ほかのキー（Tab、文字、矢印）では飛ばさない', () => {
    for (const key of ['Tab', 'a', 'ArrowDown', 'Shift']) expect(isIntroSkipKey(key)).toBe(false);
  });
});

describe('演出と1ページ目の出し分け', () => {
  it('演出の要素は、出している間とつないでいる間だけ描く', () => {
    expect(introVisible('playing')).toBe(true);
    expect(introVisible('leaving')).toBe(true);
    for (const phase of ['done', 'skipped', 'off'] as const)
      expect(introVisible(phase)).toBe(false);
  });

  it('つないだときだけ1ページ目を動かして出す。飛ばしたとき、出さなかったときは動かさない', () => {
    expect(introHandsOff('leaving')).toBe(true);
    expect(introHandsOff('done')).toBe(true);
    for (const phase of ['playing', 'skipped', 'off'] as const) {
      expect(introHandsOff(phase)).toBe(false);
    }
  });
});

describe('手順を移る向き', () => {
  it('先の手順へは進む向き、前の手順へは戻る向き', () => {
    expect(stepDirection(1, 2)).toBe('forward');
    expect(stepDirection(2, 6)).toBe('forward');
    expect(stepDirection(5, 4)).toBe('back');
    expect(stepDirection(8, 1)).toBe('back');
    expect(stepDirection(3, 3)).toBe('none');
  });

  it('前の手順の中身が消えるのを待つ。動きを減らす設定では待たない', () => {
    expect(stepLeaveMs(false)).toBe(STEP_LEAVE_MS);
    expect(stepLeaveMs(true)).toBe(0);
  });
});

describe('CSSのトークンとのそろい', () => {
  const tokens = readFileSync(join(HERE, '..', 'styles', 'tokens.css'), 'utf8');
  const [normal = '', reduced = ''] = tokens.split('@media (prefers-reduced-motion: reduce)');
  const valueOf = (css: string, name: string) =>
    new RegExp(`${name}:\\s*([^;]+);`).exec(css)?.[1]?.trim();

  it('演出の時間はtokens.cssと同じ', () => {
    const ms = (name: string) => Number.parseInt(valueOf(normal, name) ?? '', 10);
    expect(ms('--motion-intro-at-tagline') + ms('--motion-intro-text')).toBe(INTRO_SETTLED_MS);
    expect(ms('--motion-intro-at-icon')).toBeLessThan(ms('--motion-intro-at-name'));
    expect(ms('--motion-intro-at-name')).toBeLessThan(ms('--motion-intro-at-tagline'));
    expect(valueOf(normal, '--motion-intro-leave')).toBe(`${INTRO_LEAVE_MS}ms`);
    expect(valueOf(normal, '--motion-fast')).toBe(`${STEP_LEAVE_MS}ms`);
  });

  it('動きを減らす設定では、演出の時間とずらす距離が0になる', () => {
    for (const name of ['icon', 'text', 'at-icon', 'at-name', 'at-tagline', 'drift', 'leave']) {
      expect(valueOf(reduced, `--motion-intro-${name}`)).toBe('0ms');
    }
    expect(valueOf(reduced, '--motion-shift')).toBe('0px');
  });
});

describe('文言', () => {
  it('キャッチフレーズはREADMEの見出しの画像と同じ', () => {
    const header = readFileSync(
      join(HERE, '..', '..', '..', '..', 'docs', 'images', 'readme-header.svg'),
      'utf8',
    );
    expect(header).toContain(`<title>Mirune — ${INTRO_TAGLINE}</title>`);
  });
});
