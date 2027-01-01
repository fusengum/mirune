/**
 * イマーシブの再生画面（`/watch/{mediaId}`）の外枠（`ImmersiveWatch`）と、その状態を読むフック（`useImmersiveWatch`）。
 *
 * @see docs/design/immersive-mode.md §19
 * @module
 */

'use client';

import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';
import {
  type PanelState,
  type WatchTab,
  WATCH_TAB_LABELS,
  togglePanel,
  watchTabs,
} from '../../lib/immersive-player';
import type { BackPathTarget } from '../../lib/watch-back-nav';
import { type WatchBack, useWatchBack } from '../useWatchBack';
import styles from './ImmersiveWatch.module.css';

/** イマーシブの再生画面の外枠が持つ状態。プレーヤーが文脈から読む */
export interface ImmersiveWatchValue {
  /** 番組名 */
  title: string;
  /** 局と日時 */
  when: string;
  /** 戻る先（来た画面。lib/watch-back-nav.ts） */
  back: WatchBack;
  /** 出す面のタブ（同じシリーズと場面の検索は、ない番組では含まない） */
  tabs: WatchTab[];
  /** 面の開閉と、選んでいるタブ */
  panel: PanelState;
  /** 上のボタン（PC）。開いている面と同じなら閉じる */
  togglePanel: (tab: WatchTab) => void;
}

const Context = createContext<ImmersiveWatchValue | null>(null);

/**
 * イマーシブの再生画面の外枠の状態を読む。
 *
 * @returns イマーシブの再生画面の中ならその値、通常の表示（外枠がない）ならnull
 */
export function useImmersiveWatch(): ImmersiveWatchValue | null {
  return useContext(Context);
}

const TAB_ICONS: Record<WatchTab, string> = {
  scene: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5L20 20',
  series: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v6M12 7.5h.01',
};

/**
 * 上の右のボタン（PC）の絵のpath。
 *
 * @param tab 面のタブ
 * @returns 24x24の線画のpath
 */
export const panelTabIcon = (tab: WatchTab): string => TAB_ICONS[tab];

/**
 * イマーシブの再生画面の外枠。プレーヤーは映像と操作部、番組の情報は面に分け、面のタブと開閉の状態をここで持つ。
 * プレーヤー（上の戻る・番組名・面のボタン）は、この状態を文脈から読む（通常の表示では枠がないのでnull）。
 * PCは右から出る面（開くと映像を左に縮める）、スマホの縦は映像の下に常に置く。
 */
export function ImmersiveWatch({
  title,
  when,
  backInitial,
  backFallback,
  player,
  head,
  actions,
  info,
  series,
  scene,
}: {
  /** 番組名 */
  title: string;
  /** 局と日時 */
  when: string;
  /** サーバーが描いた戻る先 */
  backInitial: BackPathTarget;
  /** 来た画面が分からないときの戻る先 */
  backFallback: BackPathTarget;
  /** プレーヤー */
  player: ReactNode;
  /** 番組名・印・案内（スマホの縦では映像の下、PCでは「番組情報」のタブの先頭） */
  head: ReactNode;
  /** 「残す」などの操作の行 */
  actions: ReactNode;
  /** 説明と番組情報 */
  info: ReactNode;
  /** 同じシリーズ。ない番組ではnull */
  series: ReactNode | null;
  /** 場面を検索する。ない番組ではnull */
  scene: ReactNode | null;
}) {
  const tabs = useMemo(
    () => watchTabs({ series: series !== null, scene: scene !== null }),
    [series, scene],
  );
  const [panel, setPanel] = useState<PanelState>({ open: false, tab: 'info' });
  const toggle = useCallback((tab: WatchTab) => {
    setPanel((state) => togglePanel(state, tab));
  }, []);
  const back = useWatchBack(backInitial, backFallback);
  const value = useMemo<ImmersiveWatchValue>(
    () => ({ title, when, back, tabs, panel, togglePanel: toggle }),
    [title, when, back, tabs, panel, toggle],
  );
  const content: Record<WatchTab, ReactNode> = { info, series, scene };

  return (
    <Context.Provider value={value}>
      <div className={`${styles.frame} ${panel.open ? styles.panelOpen : ''}`}>
        <div className={styles.main}>{player}</div>
        <aside className={styles.panel} aria-label="番組">
          <div className={styles.tabBar}>
            <div role="tablist" className={styles.tabs}>
              {tabs.map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  id={`watch-tab-${tab}`}
                  aria-selected={panel.tab === tab}
                  aria-controls={`watch-tabpanel-${tab}`}
                  className={styles.tab}
                  onClick={() => {
                    setPanel((state) => ({ ...state, tab }));
                  }}
                >
                  {WATCH_TAB_LABELS[tab]}
                </button>
              ))}
            </div>
            <button
              type="button"
              className={styles.close}
              aria-label="閉じる"
              title="閉じる"
              onClick={() => {
                setPanel((state) => ({ ...state, open: false }));
              }}
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.4"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
          <div className={styles.scroll}>
            {/* 番組名と操作の行。PCは「番組情報」のタブのとき、スマホの縦はタブの上に常に出す */}
            <div className={`${styles.headBlock} ${panel.tab === 'info' ? '' : styles.headOff}`}>
              {head}
              {actions}
            </div>
            {tabs.map((tab) => (
              <div
                key={tab}
                role="tabpanel"
                id={`watch-tabpanel-${tab}`}
                aria-labelledby={`watch-tab-${tab}`}
                className={styles.tabPanel}
                hidden={panel.tab !== tab}
              >
                {content[tab]}
              </div>
            ))}
          </div>
        </aside>
      </div>
    </Context.Provider>
  );
}
