/**
 * Miruneの始まりの演出（`ImmersiveIntro`）。
 *
 * ルートのレイアウトで置き、表示の種類（通常・イマーシブ）によらず初回に出す。
 *
 * @see docs/design/immersive-mode.md §3.2、§12
 * @see docs/design/motion.md §6.1
 * @module
 */

'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { IMMERSIVE_INTRO_COOKIE, introSkippedOn } from '../../lib/immersive-intro';
import { introVisible } from '../../lib/setup-intro';
import { SetupIntro, useSetupIntro } from '../setup/SetupIntro';

const SEEN = { name: IMMERSIVE_INTRO_COOKIE, path: '/' } as const;

/**
 * Miruneの始まりの演出。部品と時間の流れは初期設定の演出（`components/setup/SetupIntro.tsx`）と同じ。
 * `offer`は最初の描画の値だけを使う。
 * 演出の間は、ほかの部品を操作も読み上げもさせず（inert）、1ページ目への移行を始めたとき
 * （飛ばしたときも）に操作を戻し、最初の見出し（ユーザーの選択では最初の人）へフォーカスを移す。
 */
export function ImmersiveIntro({
  offer,
}: {
  /** 演出を出すか（まだ見ていないとき）。最初の描画の値だけを使う */
  offer: boolean;
}) {
  const pathname = usePathname();
  const { phase, skip } = useSetupIntro(offer && !introSkippedOn(pathname), SEEN);
  const handedOff = useRef(false);

  useEffect(() => {
    if (phase === 'off') return;
    const others = [...document.body.children].filter(
      (element) => element.id !== 'immersive-intro',
    );
    if (phase === 'playing') {
      for (const element of others) element.setAttribute('inert', '');
      return;
    }
    if (handedOff.current) return;
    handedOff.current = true;
    for (const element of others) element.removeAttribute('inert');
    // 最初から操作を受ける部品（ユーザーの選択の最初の人）があればそこへ、なければ最初の見出しへ
    const target =
      document.querySelector<HTMLElement>('[data-intro-focus]') ??
      document.querySelector<HTMLElement>('h1');
    if (target?.tagName === 'H1') target.setAttribute('tabindex', '-1');
    target?.focus({ preventScroll: true });
  }, [phase]);

  return introVisible(phase) ? (
    <div id="immersive-intro">
      <SetupIntro phase={phase} onSkip={skip} variant="immersive" />
    </div>
  ) : null;
}
