/**
 * 局の一覧を地デジ・BS・CSで切り替えるタブ。番組表と、局を扱う設定の画面で使う。
 *
 * @module
 */

'use client';

import Link from 'next/link';
import { useRef } from 'react';
import {
  CHANNEL_TYPE_LABELS,
  CHANNEL_TYPE_TABS_LABEL,
  type ChannelType,
  type ChannelTypeMark,
  MARK_GLYPH,
  tabAriaLabel,
} from '../lib/channel-type-tabs';
import styles from './ChannelTypeTabs.module.css';

/** 1つのタブ（局の種類ごと） */
export interface ChannelTypeTab {
  /** 切り替える先の種類 */
  type: ChannelType;
  /** ラベルに添える文字（例：「全録2局」） */
  note?: string | null;
  /** 異常のマーク。赤（danger）か注意（warn） */
  mark?: ChannelTypeMark | null;
  /** リンクで切り替えるときの行き先（onSelectがないとき） */
  href?: string;
}

/**
 * 局の一覧を地デジ・BS・CSで切り替えるタブ。見た目は番組表の種類のチップと同じ。
 * onSelectがあれば画面の中で切り替える（タブ。左右の矢印キーで移る）。なければhrefのリンク（選んでいる種類はaria-current）。
 * 種類が1つしかないときは出さない（呼ぶ側が局のある種類だけ渡す）
 */
export function ChannelTypeTabs({
  tabs,
  selected,
  onSelect,
  panelId,
  label = CHANNEL_TYPE_TABS_LABEL,
}: {
  /** 並べるタブ。1つ以下なら何も出さない */
  tabs: readonly ChannelTypeTab[];
  /** 選んでいる種類 */
  selected: ChannelType;
  /** 画面の中で切り替えるときに呼ぶ。なければ`href`のリンクにする */
  onSelect?: (type: ChannelType) => void;
  /** タブが切り替える領域のid（onSelectのとき、aria-controlsに使う） */
  panelId?: string;
  /** タブ全体のaria-label */
  label?: string;
}) {
  const refs = useRef(new Map<ChannelType, HTMLElement>());
  if (tabs.length <= 1) return null;

  const inner = (tab: ChannelTypeTab) => {
    const mark = tab.mark ?? null;
    return (
      <>
        {mark === null ? null : (
          <span className={styles.glyph} aria-hidden="true">
            {MARK_GLYPH[mark]}
          </span>
        )}
        <span>{CHANNEL_TYPE_LABELS[tab.type]}</span>
        {tab.note === undefined || tab.note === null ? null : (
          <span className={styles.note}>{tab.note}</span>
        )}
      </>
    );
  };

  if (onSelect === undefined) {
    return (
      <nav className={styles.chips} aria-label={label}>
        {tabs.map((tab) => (
          <Link
            key={tab.type}
            href={tab.href ?? '#'}
            prefetch={false}
            scroll={false}
            className={styles.chip}
            aria-label={tabAriaLabel(
              CHANNEL_TYPE_LABELS[tab.type],
              tab.note ?? null,
              tab.mark ?? null,
            )}
            {...(tab.mark ? { 'data-mark': tab.mark } : {})}
            {...(tab.type === selected ? { 'aria-current': 'true' as const } : {})}
          >
            {inner(tab)}
          </Link>
        ))}
      </nav>
    );
  }

  const move = (from: number, step: number) => {
    const next = tabs[(from + step + tabs.length) % tabs.length];
    if (next === undefined) return;
    onSelect(next.type);
    refs.current.get(next.type)?.focus();
  };

  return (
    <div className={styles.chips} role="tablist" aria-label={label}>
      {tabs.map((tab, i) => (
        <button
          key={tab.type}
          type="button"
          role="tab"
          id={`${panelId ?? 'channel-type'}-tab-${tab.type}`}
          ref={(el) => {
            if (el === null) refs.current.delete(tab.type);
            else refs.current.set(tab.type, el);
          }}
          className={styles.chip}
          aria-selected={tab.type === selected}
          aria-controls={panelId}
          aria-label={tabAriaLabel(
            CHANNEL_TYPE_LABELS[tab.type],
            tab.note ?? null,
            tab.mark ?? null,
          )}
          tabIndex={tab.type === selected ? 0 : -1}
          {...(tab.mark ? { 'data-mark': tab.mark } : {})}
          onClick={() => {
            onSelect(tab.type);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowRight') {
              event.preventDefault();
              move(i, 1);
            } else if (event.key === 'ArrowLeft') {
              event.preventDefault();
              move(i, -1);
            } else if (event.key === 'Home') {
              event.preventDefault();
              move(0, 0);
            } else if (event.key === 'End') {
              event.preventDefault();
              move(tabs.length - 1, 0);
            }
          }}
        >
          {inner(tab)}
        </button>
      ))}
    </div>
  );
}
