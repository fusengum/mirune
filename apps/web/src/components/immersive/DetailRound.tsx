/**
 * イマーシブの番組の詳細の丸いアイコンの操作（`RoundLink`・`DetailMore`）。
 *
 * @see docs/design/immersive-mode.md §13.2
 * @module
 */

'use client';

import Link from 'next/link';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import round from '../RoundAction.module.css';
import styles from './DetailRound.module.css';

/** 丸いアイコンのリンク（「最初から」）。名前は丸の下 */
export function RoundLink({
  href,
  label,
  children,
}: {
  /** リンク先 */
  href: string;
  /** 丸の下に出す名前。読み上げの名前にも使う */
  label: string;
  /** 丸の中の絵（svgの中身） */
  children: ReactNode;
}) {
  return (
    <Link href={href} className={round.round} aria-label={label}>
      <svg className={round.circle} viewBox="0 0 24 24" aria-hidden="true">
        {children}
      </svg>
      <span>{label}</span>
    </Link>
  );
}

/**
 * 丸いアイコン「その他」（…）と、押すと開く面。中に置く操作は今の部品のまま（閉じていても作ったままにして、
 * 確認の枠や進行中の状態を失わない）。Escで閉じてボタンにフォーカスを戻す。外を押しても閉じる。
 * 確認の枠（portal）の中の操作は、閉じる条件から外す
 */
export function DetailMore({
  children,
}: {
  /** 開く面の中に置く操作 */
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const frame = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (frame.current?.contains(target) === true) return;
      if (target.closest('[role="dialog"], [role="alertdialog"]') !== null) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  return (
    <span
      ref={frame}
      className={styles.frame}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        // 面の中（portalの確認の枠を除く）でのEscだけ。窓全体を閉じる処理へは渡さない
        if (!(event.target instanceof Node) || frame.current?.contains(event.target) !== true)
          return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={round.round}
        aria-label="その他"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        <svg className={round.circle} viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="5.5" cy="12" r="1.2" fill="currentColor" />
          <circle cx="12" cy="12" r="1.2" fill="currentColor" />
          <circle cx="18.5" cy="12" r="1.2" fill="currentColor" />
        </svg>
        <span>その他</span>
      </button>
      <span id={panelId} className={styles.panel} hidden={!open}>
        {children}
      </span>
    </span>
  );
}
