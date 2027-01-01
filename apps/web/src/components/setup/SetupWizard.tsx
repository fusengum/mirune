/**
 * 初期設定ウィザード（`/setup`）の本体。手順の切り替え、下のフッター（「次へ」）、保存先の自動の登録を扱う。
 *
 * @see docs/design/setup-wizard.md §1
 * @module
 */
'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ViewTransition, useCallback, useEffect, useRef, useState } from 'react';
import { type SetupStepId, SETUP_STEPS, canOpenStep, clampStep } from '@mirune/shared/domain';
import {
  type StepDirection,
  introHandsOff,
  stepDirection,
  stepLeaveMs,
} from '../../lib/setup-intro';
import {
  type AutoStorageView,
  type SetupData,
  autoStorageChecking,
  autoStorageReady,
} from '../../lib/setup-plan';
import {
  BACK_LABEL,
  GO_HOME_LABEL,
  NEXT_HINT,
  NEXT_LABEL,
  SETUP_ALREADY_DONE_TEXT,
  SETUP_TITLE,
  setupFailureText,
  stepCounterText,
} from '../../lib/setup-messages';
import shared from '../settings/Settings.module.css';
import { AppIcon } from '../AppIcon';
import styles from './Setup.module.css';
import { SetupIntro, useSetupIntro } from './SetupIntro';
import { callApi } from './api';
import { ChannelsStep } from './steps/ChannelsStep';
import { ConfirmStep } from './steps/ConfirmStep';
import { EncodingStep } from './steps/EncodingStep';
import { NotifyStep } from './steps/NotifyStep';
import { RecordingStep } from './steps/RecordingStep';
import { TunersStep } from './steps/TunersStep';
import { WelcomeStep } from './steps/WelcomeStep';

/**
 * 手順を抜ける前に走らせる保存（「次へ」が保存を兼ねる）。trueなら進む。
 * 文を返すと、進まずに下のボタンの上へ出す。falseは手順の中で理由を出し済み
 */
export type SaveStep = () => Promise<true | false | string>;

/** 手順の中身が下のフッターに伝えること */
export interface StepControl {
  /** 進めない理由（なければnull）。「次へ」を押したときに、下のフッターと中身の終わりに出す */
  blocker: string | null;
  /** 主ボタンの文字（省けば「次へ」） */
  nextLabel?: string;
  /** 主ボタンを押せなくする（検出が動いている間のみ） */
  nextDisabled?: boolean;
  /** 下のフッターを出さない（全録を始めたあと） */
  hideFooter?: boolean;
}

/** 保存先の自動の登録の状態と、確認のやり直し */
export interface AutoStorage {
  /** 自動の登録の状態。まだ読めていなければnull */
  view: AutoStorageView | null;
  /** 確認をやり直す */
  recheck: () => void;
}

/** 各手順の部品が受け取るprops */
export interface StepProps {
  /** サーバーから読んだ、初期設定の現在の値 */
  data: SetupData;
  /** 下のフッターに、進めない理由と主ボタンの文字を伝える */
  setControl: (control: StepControl) => void;
  /** 手順を抜ける前に走らせる保存を登録する（nullで外す） */
  setSave: (fn: SaveStep | null) => void;
  /** 主ボタンの動作を置き換える（最後の手順の「全録を始める」。nullで「次へ」に戻す） */
  setPrimary: (fn: (() => void) | null) => void;
  /** サーバーの値を読み直す */
  refresh: () => void;
  /** 別の手順を開く（「変更」「チューナーに戻る」） */
  goTo: (step: SetupStepId) => void;
  /** 保存先の自動の登録 */
  storage: AutoStorage;
}

/** 手順が何も伝えていないときの既定（進めない理由なし） */
const NO_CONTROL: StepControl = { blocker: null };

/**
 * 保存先の自動の登録。ウィザードを開いたときに、インストーラーのディレクトリそのものを録画先と変換済みの
 * 保存先として登録するよう頼み、確認中のあいだは数秒ごとに読む。登録できたらサーバーの値を読み直す
 *
 * @param enabled - 自動の登録を行うか
 * @param refresh - サーバーの値を読み直す関数
 * @returns 登録の状態（view）と確認のやり直し（recheck）
 */
function useAutoStorage(enabled: boolean, refresh: () => void): AutoStorage {
  const [view, setView] = useState<AutoStorageView | null>(null);
  // 確認のやり直しの回数（変わると、やり直しを頼んで読み直す）
  const [round, setRound] = useState(0);
  const wasReady = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (retry: boolean) => {
      const result = await callApi<AutoStorageView>('POST', '/api/setup/storages/auto', {
        retry,
      }).catch(() => null);
      if (stopped) return;
      // 初期設定が完了したあと（409）は読まない
      if (result?.status === 409) return;
      const next = result?.ok === true ? result.body : null;
      if (next !== null) {
        setView(next);
        if (autoStorageReady(next) && !wasReady.current) {
          wasReady.current = true;
          refresh();
        }
        if (!autoStorageChecking(next)) return;
      }
      timer = setTimeout(() => void tick(false), 2500);
    };
    void tick(round > 0);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, round, refresh]);

  const recheck = useCallback(() => {
    wasReady.current = false;
    setView(null);
    setRound((n) => n + 1);
  }, []);
  return { view, recheck };
}

/**
 * 初期設定ウィザード。1画面で聞くのは1〜2個で、おすすめを最初から
 * 入れておき、「このままでよければ次へ」で進む。「次へ」が保存を兼ね、進めない理由は
 * 「次へ」を押したときに出す。いま開いている手順はサーバーに覚えさせ、途中でやめても続きから進める。
 * 到達した手順までは一覧から直接開ける。
 * 動き（docs/design/motion.md §6）：最初の手順を初めて開いたときは始まりの演出を出し（intro）、手順を移るときは
 * 中身（見出しとカード）だけを、進む向きに合わせて少しずらして出す。手順の一覧と下のフッターは動かさない。
 */
export function SetupWizard({
  data,
  intro = false,
}: {
  /** サーバーから読んだ、初期設定の現在の値 */
  data: SetupData;
  /** 最初の手順を初めて開くときに、始まりの演出を出すか */
  intro?: boolean;
}) {
  const router = useRouter();
  const [step, setStep] = useState<SetupStepId>(clampStep(data.state.step));
  const [reachedLocal, setReached] = useState<SetupStepId>(clampStep(data.state.reached));
  // サーバーの値が進んでいれば（別のタブで進めたなど）そちらに合わせる
  const reached = clampStep(Math.max(reachedLocal, data.state.reached));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [control, setControlState] = useState<StepControl>(NO_CONTROL);
  // 「次へ」を押して、進めない理由を出しているか
  const [tried, setTried] = useState(false);
  const save = useRef<SaveStep | null>(null);
  const primary = useRef<(() => void) | null>(null);
  const { phase: introPhase, skip: skipIntro } = useSetupIntro(intro);
  // 手順を移った向き（nullは、まだ移っていない）
  const [moved, setMoved] = useState<StepDirection | null>(null);
  // 前の手順の中身を消している間（次の手順を出す直前）
  const [leaving, setLeaving] = useState(false);
  const direction: StepDirection = moved ?? (introHandsOff(introPhase) ? 'forward' : 'none');
  const heading = useRef<HTMLHeadingElement | null>(null);
  /** 次の描画のあとで見出しへフォーカスを移す（手順を移ったとき） */
  const focusHeading = useRef(false);
  const introFocused = useRef(false);
  useEffect(() => {
    if (!focusHeading.current) return;
    focusHeading.current = false;
    heading.current?.focus({ preventScroll: true });
  }, [step]);
  // 演出が終わったら（つなぎ始めたら）、1ページ目の見出しへフォーカスを移して読み上げを始めさせる
  useEffect(() => {
    if (introPhase === 'off' || introPhase === 'playing' || introFocused.current) return;
    introFocused.current = true;
    heading.current?.focus({ preventScroll: true });
  }, [introPhase]);

  const setControl = useCallback((next: StepControl) => {
    setControlState((prev) =>
      prev.blocker === next.blocker &&
      prev.nextLabel === next.nextLabel &&
      prev.nextDisabled === next.nextDisabled &&
      prev.hideFooter === next.hideFooter
        ? prev
        : next,
    );
  }, []);
  const setSave = useCallback((fn: SaveStep | null) => {
    save.current = fn;
  }, []);
  const setPrimary = useCallback((fn: (() => void) | null) => {
    primary.current = fn;
  }, []);
  const refresh = useCallback(() => {
    router.refresh();
  }, [router]);
  // 全録を始めたあと（下のフッターを出さない間）は、保存先の確認を頼まない
  const storage = useAutoStorage(control.hideFooter !== true, refresh);

  const current = SETUP_STEPS[step - 1] ?? SETUP_STEPS[0];
  const total = SETUP_STEPS.length;

  const go = async (next: SetupStepId) => {
    if (next === step) return;
    setError(null);
    setBusy(true);
    try {
      if (save.current !== null) {
        const saved = await save.current();
        if (saved !== true) {
          if (saved !== false) setError(saved);
          return;
        }
      }
      // 手順を覚えさせる間に、前の手順の中身を短く消す（消し終わるのを待ってから次を出す）
      setLeaving(true);
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const [result] = await Promise.all([
        callApi('PUT', '/api/setup/step', { step: next }).catch(() => null),
        new Promise((resolve) => setTimeout(resolve, stepLeaveMs(reduced))),
      ]);
      if (result?.ok !== true) {
        setError(setupFailureText(result));
        return;
      }
      save.current = null;
      primary.current = null;
      setControlState(NO_CONTROL);
      setTried(false);
      setMoved(stepDirection(step, next));
      focusHeading.current = true;
      setStep(next);
      setReached((prev) => (next > prev ? next : prev));
      window.scrollTo({ top: 0 });
      router.refresh();
    } catch {
      setError(setupFailureText(null));
    } finally {
      setLeaving(false);
      setBusy(false);
    }
  };
  const goTo = (next: SetupStepId) => {
    void go(next);
  };

  /** 主ボタン。進めない理由があれば出して止まり、なければ保存して次へ（最後の手順は開始の確認） */
  const onNext = () => {
    if (control.blocker !== null) {
      setTried(true);
      return;
    }
    setTried(false);
    if (primary.current !== null) {
      primary.current();
      return;
    }
    void go(clampStep(step + 1));
  };

  const stepProps: StepProps = { data, setControl, setSave, setPrimary, refresh, goTo, storage };
  const content = (() => {
    switch (step) {
      case 1:
        return <WelcomeStep {...stepProps} />;
      case 2:
        return <TunersStep {...stepProps} />;
      case 3:
        return <ChannelsStep {...stepProps} />;
      case 4:
        return <RecordingStep {...stepProps} />;
      case 5:
        return <EncodingStep {...stepProps} />;
      case 6:
        return <NotifyStep {...stepProps} />;
      case 7:
        return <ConfirmStep {...stepProps} />;
    }
  })();

  const percent = Math.round(((step - 1) / (total - 1)) * 100);
  const blocked = tried && control.blocker !== null;
  const footer = control.hideFooter !== true;
  // 失敗と進めない理由は、押したボタンの近くで見えるよう、下のフッターのボタンの上に出す（狭い画面でも出す）
  const footerNotice: { tone: 'danger' | 'warn'; text: string } | null =
    error !== null
      ? { tone: 'danger', text: error }
      : blocked && control.blocker !== null
        ? { tone: 'warn', text: control.blocker }
        : null;
  // 下のフッターの案内文：「このままでよければ」（途中の手順で、上に何も出していないときのみ）
  const hint =
    footerNotice === null && control.blocker === null && step > 1 && step < total ? NEXT_HINT : '';

  return (
    // 手順を移ったあとの読み直し（router.refresh）で、ページ全体の切り替わり（PageTransition）を走らせない。
    // 動かすのは手順の中身（.stepBody）のみ
    <ViewTransition update="none">
      <div
        className={styles.page}
        inert={introPhase === 'playing'}
        {...(footer && footerNotice !== null ? { 'data-footer-notice': 'true' } : {})}
      >
        <header className={styles.header}>
          <span className={styles.brand}>
            <AppIcon className={styles.brandIcon} />
            Mirune
          </span>
          <span className={styles.headerTitle}>{SETUP_TITLE}</span>
          <span className={styles.spacer} />
        </header>
        <div className={styles.body}>
          <ol className={styles.steps} aria-label="初期設定の手順" data-tv-group="setup-steps">
            {SETUP_STEPS.map((s) => {
              const openable =
                canOpenStep(s.id, { reached }) && s.id !== step && control.hideFooter !== true;
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    className={`${styles.step} ${s.id < step ? styles.stepDone : ''}`}
                    disabled={!openable || busy}
                    {...(s.id === step ? { 'aria-current': 'step' as const } : {})}
                    onClick={() => {
                      goTo(s.id);
                    }}
                  >
                    <span className={styles.stepNumber} aria-hidden={s.id < step}>
                      {s.id < step ? '✓' : s.id}
                    </span>
                    {s.id < step ? <span className="visually-hidden">済み</span> : null}
                    {s.label}
                  </button>
                </li>
              );
            })}
          </ol>
          <main className={styles.main}>
            <div className={styles.progressBar} aria-hidden="true">
              <div className={styles.progressTrack}>
                <div className={styles.progressFill} style={{ width: `${percent}%` }} />
              </div>
            </div>
            {/* 手順ごとに作り直して、入れ替わりの動きをやり直す */}
            <div
              key={step}
              className={styles.stepBody}
              data-direction={direction}
              {...(leaving ? { 'data-leaving': 'true' } : {})}
            >
              <div className={styles.heading}>
                <h1 ref={heading} tabIndex={-1} className={styles.title}>
                  {current.label}
                </h1>
                <span className={styles.counter}>{stepCounterText(step, total)}</span>
              </div>
              {content}
              {footer || footerNotice === null ? null : (
                <p className={shared.notice} data-tone={footerNotice.tone} role="alert">
                  {footerNotice.text}
                </p>
              )}
            </div>
          </main>
        </div>
        {footer ? (
          <div className={styles.footer} data-tv-group="setup-footer">
            {footerNotice === null ? null : (
              <div className={styles.footerNotice} data-tone={footerNotice.tone} role="alert">
                <p>{footerNotice.text}</p>
                {footerNotice.text === SETUP_ALREADY_DONE_TEXT ? (
                  <Link className={shared.button} href="/">
                    {GO_HOME_LABEL}
                  </Link>
                ) : null}
              </div>
            )}
            <div className={styles.footerInner}>
              <button
                type="button"
                className={shared.button}
                disabled={step <= 1 || busy}
                onClick={() => {
                  goTo(clampStep(step - 1));
                }}
              >
                {BACK_LABEL}
              </button>
              <p className={styles.hint}>{hint}</p>
              <button
                type="button"
                className={`${shared.button} ${shared.primary}`}
                disabled={busy || control.nextDisabled === true}
                aria-busy={busy}
                onClick={onNext}
              >
                {control.nextLabel ?? NEXT_LABEL}
              </button>
            </div>
          </div>
        ) : null}
      </div>
      <SetupIntro phase={introPhase} onSkip={skipIntro} />
    </ViewTransition>
  );
}
