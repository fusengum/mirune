/**
 * PINの4桁の入力部品。ユーザーの選択・個人設定・ユーザーの追加と変更で使う。
 *
 * @see docs/design/users.md §4
 * @module
 */
'use client';

import { useEffect, useRef } from 'react';
import { PIN_LABEL } from '../../lib/viewer-messages';
import styles from './Viewers.module.css';

/**
 * PINの4桁の入力（4つの枠。入力は上に重ねた透明な1つの欄が受ける。数字のキーボードが出る）。
 * 4桁入れ終えると`onComplete`を呼ぶ
 */
export function PinInput({
  value,
  onChange,
  onComplete,
  bad = false,
  disabled = false,
  autoFocus = false,
}: {
  /** 入力した数字（最大4桁） */
  value: string;
  /** 入力が変わったときに呼ぶ */
  onChange: (value: string) => void;
  /** 4桁入れ終えたときに呼ぶ */
  onComplete?: (value: string) => void;
  /** 間違いの表示にする */
  bad?: boolean;
  /** 入力を受けない */
  disabled?: boolean;
  /** 開いたときに欄へフォーカスを置く */
  autoFocus?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // 無効の間は欄の焦点が外れるので、使えるようになったときに戻す（間違えたあとにキーボードが閉じない）
    if (autoFocus && !disabled) input.current?.focus();
  }, [autoFocus, disabled]);
  return (
    <span className={styles.pin} data-bad={bad} role="group" aria-label={PIN_LABEL}>
      {[0, 1, 2, 3].map((i) => (
        <span key={i} className={styles.pinCell} data-current={i === value.length && !disabled}>
          {i < value.length ? '●' : ''}
        </span>
      ))}
      <input
        ref={input}
        className={styles.pinInput}
        // `type="password"`にすると、パスワードマネージャーの入力と保存の案内が出る（欄は透明なので数字は見えない）
        type="text"
        inputMode="numeric"
        autoComplete="off"
        data-1p-ignore=""
        data-lpignore="true"
        data-bwignore=""
        data-form-type="other"
        maxLength={4}
        aria-label={PIN_LABEL}
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value.replace(/\D/g, '').slice(0, 4);
          onChange(next);
          if (next.length === 4) onComplete?.(next);
        }}
      />
    </span>
  );
}
