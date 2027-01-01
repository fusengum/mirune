/**
 * ダイアログや確認の文の開閉に合わせてフォーカスを戻す・移すフック。
 *
 * @module
 */
'use client';

import { useEffect, useRef } from 'react';

/**
 * activeになった時点で操作していた要素を覚え、inactiveになるか外れたときにフォーカスを戻す。枠の中へ移すeffectより前に呼ぶ
 *
 * @param active - 戻す対象の期間か（既定はtrue）
 */
export function useRestoreFocus(active = true): void {
  useEffect(() => {
    if (!active) return;
    const opener = document.activeElement;
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [active]);
}

/**
 * ボタンを確認の文に差し替える部品用。確認が出たら「いいえ」へ、閉じたら元のボタンへフォーカスを移す
 * （差し替えで押したボタンが外れ、フォーカスがページの先頭へ落ちるのを防ぐ）
 *
 * @param confirming - 確認の文を出しているか
 * @returns 「いいえ」のボタンと元のボタンに付けるref
 */
export function useInlineConfirmFocus(confirming: boolean) {
  const decline = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLButtonElement>(null);
  const was = useRef(false);
  useEffect(() => {
    if (confirming) decline.current?.focus();
    else if (was.current) main.current?.focus();
    was.current = confirming;
  }, [confirming]);
  return { decline, main };
}
