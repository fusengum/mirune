/**
 * 操作部の小さな選択メニュー（再生する映像・解像度・音声）。`PlayerControls`が並べる。
 *
 * @module
 */
'use client';

import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { menuShift } from '../lib/player-menu';
import styles from './Player.module.css';

/** 一覧の中で矢印キーが巡る項目（選択肢と、下の操作） */
const ITEM_SELECTOR = '[role="menuitemradio"], [role="menuitem"]';

/** メニューの1項目 */
export interface MenuItem {
  /** 選択したときに`onSelect`へ渡す値 */
  value: string;
  /** 項目の表示名 */
  label: string;
  /** 項目の右に添える文（DRの期限など）。なければ省く */
  hint?: string | null | undefined;
}

/** メニューのprops */
interface Props {
  /** ボタンに出す、いまの値（「1080p」「DR」など） */
  label: string;
  /** 狭い画面（1023px以下）でlabelの代わりに出す短い名前。なければlabelのまま */
  shortLabel?: string;
  /** 読み上げ用の名前（「解像度」「再生する映像」「音声」） */
  ariaLabel: string;
  /** 選択肢 */
  items: MenuItem[];
  /** 選択している項目の`value` */
  selected: string;
  /** 項目を選んだ（いまの選択と同じ項目では呼ばない） */
  onSelect: (value: string) => void;
  /** 一覧の下に出す操作（「この解像度を既定にする」など）。disabledのときは説明の文として出す */
  footer?: { label: string; disabled?: boolean; onClick: () => void };
  /** 操作部を表示しているか（隠れたら一覧を閉じ、ボタンにフォーカスを受けさせない） */
  visible: boolean;
  /** 操作部に触れた（隠す時計を戻す） */
  onInteract: () => void;
}

/**
 * 操作部に置く小さな選択（再生する映像、解像度、音声）。ボタンを押すと、上に選択肢の一覧が開く（ラジオの形）。
 * 開いている間は、↑ ↓（Home・Endも）で一覧の中を移動し、Enter・Spaceで選ぶ。矢印キーは一覧の中の移動に使うので、
 * プレーヤーの移動（← →）や音量（↑ ↓）には使わない（`lib/player-keys.ts`がpopupとして見送る）。
 * 外を押す、Esc、選ぶ、のどれかで閉じ、閉じたらボタンにフォーカスを戻す。
 */
export function PlayerMenu({
  label,
  shortLabel,
  ariaLabel,
  items,
  selected,
  onSelect,
  footer,
  visible,
  onInteract,
}: Props) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) buttonRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current !== null && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  // 一覧はボタンの右の端にそろえて開く。ボタンが左に寄っていて一覧が広いと（DRの期限の文など）、
  // プレーヤーの左の外にはみ出すので、プレーヤー（なければ画面）の中に収まるよう横にずらす
  // （描き直しを増やさないよう、stateを使わずに一覧の要素へ直接書く。一覧は開くたびに作り直される）
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || menu === null) return;
    const rect = menu.getBoundingClientRect();
    const frame = wrapRef.current?.closest(`.${styles.player}`)?.getBoundingClientRect();
    const shift = menuShift(rect, frame ?? { left: 0, right: window.innerWidth });
    menu.style.transform = shift === 0 ? '' : `translateX(${shift}px)`;
  }, [open]);

  // 開いたら、選んでいる項目（なければ先頭）にフォーカスを移す
  useEffect(() => {
    if (!open) return;
    const nodes = menuRef.current?.querySelectorAll<HTMLButtonElement>(ITEM_SELECTOR);
    if (nodes === undefined || nodes.length === 0) return;
    const checked = Array.from(nodes).find((node) => node.getAttribute('aria-checked') === 'true');
    (checked ?? nodes[0])?.focus();
  }, [open]);

  // 操作部が隠れたら一覧も閉じる（描画の中で前の値と比べる。Reactの勧める書き方）
  const [wasVisible, setWasVisible] = useState(visible);
  if (wasVisible !== visible) {
    setWasVisible(visible);
    if (!visible) setOpen(false);
  }

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const nodes = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(ITEM_SELECTOR),
    );
    const index = nodes.findIndex((node) => node === document.activeElement);
    let next: number | null = null;
    switch (event.key) {
      case 'ArrowDown':
        next = index < 0 ? 0 : (index + 1) % nodes.length;
        break;
      case 'ArrowUp':
        next = index < 0 ? nodes.length - 1 : (index - 1 + nodes.length) % nodes.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = nodes.length - 1;
        break;
      case 'Tab':
        close(false);
        return;
      default:
        return;
    }
    event.preventDefault();
    nodes[next]?.focus();
  };

  return (
    <div ref={wrapRef} className={styles.menuWrap}>
      <button
        ref={buttonRef}
        type="button"
        className={`${styles.iconButton} ${styles.menuButton}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${ariaLabel}：${label}`}
        title={ariaLabel}
        tabIndex={visible ? 0 : -1}
        onClick={() => {
          setOpen((value) => !value);
          onInteract();
        }}
      >
        {shortLabel === undefined ? (
          label
        ) : (
          <>
            <span className={styles.labelLong}>{label}</span>
            <span className={styles.labelShort}>{shortLabel}</span>
          </>
        )}
      </button>
      {open ? (
        <div
          ref={menuRef}
          className={styles.menu}
          role="menu"
          aria-label={ariaLabel}
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item) => (
            <button
              key={item.value}
              type="button"
              role="menuitemradio"
              aria-checked={item.value === selected}
              className={styles.menuItem}
              onClick={() => {
                close(true);
                if (item.value !== selected) onSelect(item.value);
              }}
            >
              <span className={styles.menuCheck} aria-hidden="true">
                {item.value === selected ? '✓' : ''}
              </span>
              {item.label}
              {item.hint === undefined || item.hint === null ? null : (
                <span className={styles.menuHint}>{item.hint}</span>
              )}
            </button>
          ))}
          {footer === undefined ? null : footer.disabled === true ? (
            <p className={styles.menuNote}>{footer.label}</p>
          ) : (
            <button
              type="button"
              role="menuitem"
              className={`${styles.menuItem} ${styles.menuFooter}`}
              onClick={() => {
                footer.onClick();
              }}
            >
              {footer.label}
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}
