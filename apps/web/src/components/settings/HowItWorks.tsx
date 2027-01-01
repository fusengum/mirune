/**
 * 設定の「全録のしくみ」の図と、それを開くリンク・目次のボタン。
 *
 * 枠（HowItWorksProvider）が図を重ねて表示し、リンクとボタンは枠のContext経由で図を開く。
 * 設定の各画面で使う。
 *
 * @see docs/design/settings-rethink.md §2
 * @module
 */

'use client';

import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { AsideIcon, asideLinkClass } from '../AsideLink';
import {
  FIGURE_VARIES_NOTE,
  FLOW_ARROW_AS_RECORDED,
  FLOW_ARROW_CONVERT,
  FLOW_ARROW_KEEP,
  FLOW_ARROW_STORE,
  FLOW_STORE_TITLE,
  FLOW_KEEP_NOTE,
  FLOW_TIMESHIFT_NOTE,
  HOW_IT_WORKS_CLOSE,
  HOW_IT_WORKS_TITLE,
  SETTING_MAP,
  SETTING_MAP_STORE,
  SETTING_MAP_TITLE,
  TIMELINE_CELL_STORE,
  TIMELINE_CELLS,
  TIMELINE_KEPT_BAR,
  TIMELINE_ROWS,
  TIMELINE_NOTE,
  TIMELINE_NOTE_STORE,
  TIMELINE_TITLE,
  type HowItWorksFigure,
} from '../../lib/how-it-works';
import { HOW_IT_WORKS_ICON_PATH } from '../../lib/settings-nav';
import styles from './HowItWorks.module.css';
import shared from './Settings.module.css';
import { SettingsIcon } from './SettingsIcon';

const OpenContext = createContext<((from: HTMLElement) => void) | null>(null);

/**
 * 図を開く関数を取り出す。
 *
 * @returns 図を開く関数（引数は開いたボタン）。枠（HowItWorksProvider）の外ではnull
 */
function useOpenHowItWorks(): ((from: HTMLElement) => void) | null {
  return useContext(OpenContext);
}

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/**
 * 「全録のしくみ」の図と、それを重ねて表示する枠。PCは中央、スマホは下からのシート。
 * 開くと閉じるボタンにフォーカスが入り、枠の外へは出ない。Esc、背景、閉じるで閉じ、閉じたら開いたボタンへ戻る。
 */
export function HowItWorksProvider({
  figure,
  children,
}: {
  /** 図に出す内容 */
  figure: HowItWorksFigure;
  /** 枠の中に置く画面。リンクとボタンは、この中に置いたときだけ表示する */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);

  // 閉じたときに戻す先は、押したボタン（Safariはボタンを押してもフォーカスが移らないため、押した要素を渡す）
  const show = useCallback((from: HTMLElement) => {
    opener.current = from;
    setOpen(true);
  }, []);
  const hide = useCallback(() => {
    setOpen(false);
    opener.current?.focus();
    opener.current = null;
  }, []);

  useEffect(() => {
    if (!open) return;
    close.current?.focus();
    // 捕捉の段で受けて止める（後ろの枠もEscを拾うため）。Tabは枠の中で回す
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        hide();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = [...(dialog.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      const first = items[0];
      const last = items[items.length - 1];
      if (first === undefined || last === undefined) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, hide]);

  return (
    <OpenContext.Provider value={show}>
      {children}
      {open ? (
        <>
          <div className={styles.backdrop} onClick={hide} aria-hidden="true" />
          <div
            ref={dialog}
            className={styles.sheet}
            role="dialog"
            aria-modal="true"
            aria-label={HOW_IT_WORKS_TITLE}
          >
            <div className={styles.handle} />
            <div className={styles.head}>
              <h2 className={styles.title}>{HOW_IT_WORKS_TITLE}</h2>
              <button ref={close} type="button" className={shared.button} onClick={hide}>
                {HOW_IT_WORKS_CLOSE}
              </button>
            </div>
            <HowItWorksFigureView figure={figure} />
          </div>
        </>
      ) : null}
    </OpenContext.Provider>
  );
}

/**
 * 「全録のしくみ」を開くリンク。既定は説明の文の末尾（下線）。`aside`はバーの横に単独で置く形（アイコン付き・下線なし）。
 * 枠の外に置いたときは何も出さない
 */
export function HowItWorksLink({
  aside = false,
}: {
  /** trueならバーの横に単独で置く形（アイコン付き・下線なし）。既定はfalse */
  aside?: boolean;
}) {
  const open = useOpenHowItWorks();
  if (open === null) return null;
  return (
    <button
      type="button"
      className={aside ? asideLinkClass : styles.link}
      aria-haspopup="dialog"
      onClick={(event) => {
        open(event.currentTarget);
      }}
    >
      {aside ? <AsideIcon icon="info" /> : null}
      {HOW_IT_WORKS_TITLE}
    </button>
  );
}

/** 設定の目次の最後の項目を表示する。見た目は目次のリンクと同じで、押すと図を開く */
export function HowItWorksNavButton() {
  const open = useOpenHowItWorks();
  if (open === null) return null;
  return (
    <button
      type="button"
      className={`${shared.navLink} ${styles.navButton}`}
      aria-haspopup="dialog"
      onClick={(event) => {
        open(event.currentTarget);
      }}
    >
      <SettingsIcon path={HOW_IT_WORKS_ICON_PATH} />
      {HOW_IT_WORKS_TITLE}
    </button>
  );
}

/**
 * 流れの図、1本の番組を見られる期間、設定で変えられる項目を表示する。
 * 期間のバーには、時間帯ごとに視聴できる映像を書く
 */
function HowItWorksFigureView({ figure }: { figure: HowItWorksFigure }) {
  // DR（放送画質）のまま残す間は、変換済みの代わりに「残す番組」（DRのまま）を描く（docs/design/dr-store.md §16.6）
  const dr = figure.drStore === true;
  return (
    <div className={styles.figure}>
      <div className={styles.flow}>
        <div className={styles.box}>
          <b>
            <i className={styles.num}>1</i>全録
          </b>
          <span>{FLOW_TIMESHIFT_NOTE}</span>
        </div>
        <div className={styles.arrow}>
          <i />
          <span>{FLOW_ARROW_AS_RECORDED}</span>
        </div>
        <div className={styles.box} data-kind="dr">
          <b>
            <i className={styles.num}>2</i>DR（放送画質）
          </b>
          <span>{figure.drNote}</span>
        </div>
        <div className={styles.arrow}>
          <i />
          <span>
            <i className={styles.num}>3</i>
            {dr ? FLOW_ARROW_STORE : FLOW_ARROW_CONVERT}
          </span>
        </div>
        <div className={styles.box} data-kind={dr ? 'dr' : 'converted'}>
          <b>
            <i className={styles.num}>4</i>
            {dr ? FLOW_STORE_TITLE : '変換済み'}
          </b>
          <span>{figure.convertedNote}</span>
        </div>
        <div className={styles.arrow}>
          <i />
          <span>{FLOW_ARROW_KEEP}</span>
        </div>
        <div className={styles.box} data-kind="kept">
          <b>残した番組</b>
          <span>{FLOW_KEEP_NOTE}</span>
        </div>
      </div>

      <h3 className={shared.fieldLabel}>{TIMELINE_TITLE}</h3>
      <div className={styles.timeline}>
        <span className={styles.pad} />
        <div className={styles.axis}>
          <span>放送</span>
          {dr ? <span data-blank="" aria-hidden="true" /> : <span>{figure.drAxis}</span>}
          <span>{figure.convertedAxis}</span>
        </div>
        <span className={styles.rowName}>{TIMELINE_ROWS.normal}</span>
        <div className={styles.track}>
          {/* スマホで折り返すときは「・」のあとで改める（語の途中で折り返さない） */}
          {dr ? (
            <i data-kind="dr" data-wide="">
              {TIMELINE_CELL_STORE}
            </i>
          ) : (
            <>
              <i data-kind="dr">{TIMELINE_CELLS.both.replace('・', '・\u200b')}</i>
              <i data-kind="converted">{TIMELINE_CELLS.convertedOnly}</i>
            </>
          )}
          <i data-kind="gone">{TIMELINE_CELLS.gone}</i>
        </div>
        <span className={styles.rowName}>{TIMELINE_ROWS.kept}</span>
        <div className={styles.track}>
          <i data-kind="kept">{TIMELINE_KEPT_BAR}</i>
        </div>
      </div>
      <p className={shared.cardNote}>
        {dr ? TIMELINE_NOTE_STORE : TIMELINE_NOTE}
        {figure.varies ? FIGURE_VARIES_NOTE : null}
      </p>

      <h3 className={shared.fieldLabel}>{SETTING_MAP_TITLE}</h3>
      <ol className={styles.map}>
        {(dr ? SETTING_MAP_STORE : SETTING_MAP).map((item, index) => (
          <li key={item.label}>
            <i className={styles.num}>{index + 1}</i>
            <span>{item.label}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
