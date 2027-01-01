/**
 * 初期設定ウィザードの始まりの演出のうち、画面の部品から切り離せる部分。
 *
 * 出すかどうかの判定、時間の流れ、飛ばす操作を持つ。DOMには触らない（テストはタイマーを差し替えて行う）。
 * CSSの側の時間は`tokens.css`の`--motion-intro-*`で、ここの値とそろえてある（`setup-intro.test.ts`が見張る）。
 *
 * @see docs/design/motion.md §6
 * @module
 */

/** 一度見たことを覚えるcookie。ブラウザを閉じるまで（期限を付けない）。値は'1'のみ */
export const SETUP_INTRO_COOKIE = 'mirune_setup_intro';

/** 演出に出す名前（READMEの見出しの画像`docs/images/readme-header.svg`と同じ） */
export const INTRO_NAME = 'Mirune';
/** 演出に出すキャッチフレーズ（READMEの見出しの画像と同じ） */
export const INTRO_TAGLINE = 'レコーダーの全録体験を、PCでも。';
/** 演出の右下に小さく出す案内 */
export const INTRO_SKIP_HINT = '画面を選択するとスキップできます';

/**
 * 時間の流れ（ミリ秒）。アイコン（150msから420ms）→ 名前（520msから360ms）→ キャッチフレーズ（820msから360ms）
 * の順に現れ、HOLDまで見せてから、LEAVEかけて全体を薄くして1ページ目へつなぐ。
 * SETTLEDは、キャッチフレーズまで出そろう時刻
 */
export const INTRO_SETTLED_MS = 820 + 360;
/** 出そろってから全体を見せる時間（ミリ秒） */
export const INTRO_HOLD_MS = 2000;
/** 全体を薄くして1ページ目へつなぐ時間（ミリ秒） */
export const INTRO_LEAVE_MS = 360;
/** 動きを減らす設定：動かさずに並べて見せる時間。そのあとは重ねずに切り替える */
export const INTRO_REDUCED_HOLD_MS = 700;

/**
 * 演出を出すのは、最初の手順を初めて開いたときのみ。途中の手順から再開したとき、先の手順まで進んでから
 * 1に戻って読み込み直したとき、同じブラウザで一度見たあとは出さない
 *
 * @param input - 今の手順、これまでに進んだ最も先の手順、一度見たか
 * @returns 出すときtrue
 */
export function shouldOfferIntro(input: { step: number; reached: number; seen: boolean }): boolean {
  return input.step === 1 && input.reached === 1 && !input.seen;
}

/**
 * 演出を飛ばすキー（`KeyboardEvent.key`）かを調べる。
 *
 * @param key - 押されたキー
 * @returns 飛ばすキーならtrue
 */
export function isIntroSkipKey(key: string): boolean {
  return key === 'Enter' || key === ' ' || key === 'Spacebar' || key === 'Escape' || key === 'Esc';
}

/**
 * 演出の時間を返す。
 *
 * @param reducedMotion - 動きを減らす設定か
 * @returns 見せる時間と、薄くする時間（ミリ秒）
 */
export function introTimings(reducedMotion: boolean): { holdMs: number; leaveMs: number } {
  return reducedMotion
    ? { holdMs: INTRO_REDUCED_HOLD_MS, leaveMs: 0 }
    : { holdMs: INTRO_HOLD_MS, leaveMs: INTRO_LEAVE_MS };
}

/**
 * 演出の状態。
 * - playing：演出を出している（下のウィザードは操作も読み上げもさせない）
 * - leaving：演出を薄くしながら、1ページ目を出している
 * - done：終わった
 * - skipped：飛ばした（1ページ目をすぐ、動かさずに出す）
 * - off：出さない（最初から1ページ目）
 */
export type IntroPhase = 'playing' | 'leaving' | 'done' | 'skipped' | 'off';

/**
 * 演出が画面に残っているか（要素を描くか）を調べる。
 *
 * @param phase - 演出の状態
 * @returns 残っているときtrue
 */
export const introVisible = (phase: IntroPhase): boolean =>
  phase === 'playing' || phase === 'leaving';

/**
 * 演出から1ページ目へつなぐとき、手順の中身を「進む」向きの動きで出すか（飛ばしたときは動かさない）を調べる。
 *
 * @param phase - 演出の状態
 * @returns 動きで出すときtrue
 */
export const introHandsOff = (phase: IntroPhase): boolean =>
  phase === 'leaving' || phase === 'done';

/** 動いている演出の操作 */
export interface IntroRun {
  /** 飛ばす。終わったあとに呼んでも何もしない */
  skip: () => void;
  /** 画面を離れるときにタイマーを止める（状態は変えない） */
  stop: () => void;
}

/**
 * 演出を始める。playingから始まっている前提で、leaving → doneの順にonPhaseを呼ぶ。
 * 動きを減らす設定では、leavingを挟まずにdoneにする
 *
 * @param options - 動きを減らす設定か、状態が変わるたびに呼ぶ関数、タイマー（省けばsetTimeout・clearTimeout。テストで差し替える）
 * @returns 飛ばす・止める操作
 */
export function runIntro(options: {
  reducedMotion: boolean;
  onPhase: (phase: IntroPhase) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
}): IntroRun {
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer =
    options.clearTimer ??
    ((id) => {
      clearTimeout(id as ReturnType<typeof setTimeout>);
    });
  const { holdMs, leaveMs } = introTimings(options.reducedMotion);
  let timer: unknown = null;
  let finished = false;

  const finish = (phase: IntroPhase) => {
    if (finished) return;
    finished = true;
    if (timer !== null) clearTimer(timer);
    timer = null;
    options.onPhase(phase);
  };

  timer = setTimer(() => {
    if (leaveMs === 0) {
      finish('done');
      return;
    }
    options.onPhase('leaving');
    timer = setTimer(() => {
      finish('done');
    }, leaveMs);
  }, holdMs);

  return {
    skip: () => {
      finish('skipped');
    },
    stop: () => {
      if (timer !== null) clearTimer(timer);
      timer = null;
      finished = true;
    },
  };
}

/** 手順を移る向き。forwardは先の手順へ、backは前の手順へ、noneは動かさない（最初の表示） */
export type StepDirection = 'forward' | 'back' | 'none';

/** 手順を移るとき、前の手順の中身が消える時間（ミリ秒。`tokens.css`の`--motion-fast`）。動きを減らす設定では待たない */
export const STEP_LEAVE_MS = 120;
/**
 * 手順を移るとき、前の手順の中身が消えるまで待つ時間を返す。
 *
 * @param reducedMotion - 動きを減らす設定か
 * @returns 待つ時間（ミリ秒）
 */
export const stepLeaveMs = (reducedMotion: boolean): number => (reducedMotion ? 0 : STEP_LEAVE_MS);

/**
 * 手順を移る向きを決める。
 *
 * @param from - 移る前の手順
 * @param to - 移る先の手順
 * @returns 向き
 */
export function stepDirection(from: number, to: number): StepDirection {
  if (to > from) return 'forward';
  if (to < from) return 'back';
  return 'none';
}
