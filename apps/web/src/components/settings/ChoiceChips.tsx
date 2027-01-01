/**
 * 選択のチップ（ChoiceChips）と、局のチップ（ChipToggle）、その並び（ChipGrid）。設定の画面で使用する。
 *
 * @see docs/design/settings-rethink.md §7
 * @module
 */
'use client';

import { type KeyboardEvent, useRef } from 'react';
import styles from './Chips.module.css';

/**
 * 値をひとつ選ぶチップの並び。
 * radiogroupとして作り、矢印キーでチップを移る（移ったチップがそのまま選択される）。選べる値が4つを超える場合や
 * 局ごとの表は、selectを使用する。
 */
export function ChoiceChips<T extends string | number>({
  label,
  options,
  value,
  disabled = false,
  onChange,
}: {
  /** 読み上げの名前（見える見出しを別に置く） */
  label: string;
  /** 選べる値と、画面に出す名前 */
  options: readonly { value: T; label: string }[];
  /** 選んでいる値。options にない値（局ごとに別の値にしてあるなど）ならどれも選ばない */
  value: T | null;
  /** 操作を止める */
  disabled?: boolean;
  /** 選択が変わったときに呼ぶ */
  onChange: (value: T) => void;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const selected = options.findIndex((o) => o.value === value);
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = (index + step + options.length) % options.length;
    const option = options[next];
    if (option === undefined) return;
    onChange(option.value);
    refs.current[next]?.focus();
  };
  return (
    <div className={styles.choices} role="radiogroup" aria-label={label}>
      {options.map((option, index) => (
        <button
          key={String(option.value)}
          ref={(element) => {
            refs.current[index] = element;
          }}
          type="button"
          role="radio"
          className={styles.choice}
          aria-checked={index === selected}
          // 選択しているチップだけがTabで止まる（どれも選んでいなければ先頭）
          tabIndex={index === (selected < 0 ? 0 : selected) ? 0 : -1}
          disabled={disabled}
          onClick={() => {
            onChange(option.value);
          }}
          onKeyDown={(event) => {
            onKey(event, index);
          }}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** 局のチップ（チェック付き。押すとオン・オフ）。幅に合わせて並ぶ数が変わる */
export function ChipToggle({
  label,
  pressed,
  disabled = false,
  mark,
  onToggle,
}: {
  /** チップの名前 */
  label: string;
  /** オンになっている */
  pressed: boolean;
  /** 操作を止める */
  disabled?: boolean;
  /** 名前の後ろに添えるマーカー（「￥」など） */
  mark?: React.ReactNode;
  /** 押したときに呼ぶ */
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={styles.chip}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onToggle}
    >
      <i className={styles.chipBox} aria-hidden="true" />
      {label}
      {mark}
    </button>
  );
}

/** チップを幅に合わせて並べる入れ物 */
export function ChipGrid({
  children,
}: {
  /** 並べるチップ */
  children: React.ReactNode;
}) {
  return <div className={styles.chips}>{children}</div>;
}
