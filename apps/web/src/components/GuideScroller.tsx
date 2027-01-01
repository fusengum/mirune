/**
 * 番組表のスクロール枠と、表の中の「いま」の線。
 *
 * スクロール位置の初期化、短い番組のセルの展開、イマーシブの金の枠と下のバーの更新を、DOMを直接書いて行う。
 *
 * @see docs/design/immersive-mode.md §3.5
 * @module
 */

'use client';

import { type ReactNode, useEffect, useRef, useState } from 'react';
import { type GuideDay, MINUTES_PER_DAY, dayStart, initialScrollMinute } from '../lib/guide-time';
import { tapAction } from '../lib/immersive-guide';
import { type LiveResult } from '../lib/live-poller';
import styles from './Guide.module.css';
import { useLivePoll } from './useLivePoll';

/**
 * 表をスクロールさせる枠。開いたときに、今日なら「いま」の少し前、ほかの日なら夕方まで送っておく。
 * 日や種別が変わると親が作り直す（key）ので、番組を選んだだけでは位置は動かない。
 */
export function GuideScroller({
  day,
  immersive = false,
  children,
}: {
  /** 表示している放送日 */
  day: GuideDay;
  /** イマーシブ：セルの広げ方の代わりに、金の枠と下のバーを動かす（セルごとの状態も再描画もない） */
  immersive?: boolean;
  /** スクロールさせる表 */
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const scroller = ref.current;
    if (scroller === null) return;
    const body = scroller.querySelector<HTMLElement>('[data-guide-body]');
    if (body === null) return;
    // 見出しの行は貼りついているので、その日の始まりからの分に1分あたりの高さを掛けた位置が上端になる
    const perMinute = body.offsetHeight / MINUTES_PER_DAY;
    scroller.scrollTop = Math.round(initialScrollMinute(new Date(), day) * perMinute);
  }, [day]);

  // 短い番組のセルを、読める大きさに広げて浮かせる（見た目はGuide.module.cssのdata-expanded）。
  // 端末の種類はCSSのメディア特性で分ける：マウスのある端末は (hover: hover)、タッチの端末は (hover: none)
  useEffect(() => {
    const scroller = ref.current;
    if (scroller === null || immersive) return;
    const mouse = window.matchMedia('(hover: hover)');
    const touch = window.matchMedia('(hover: none)');
    let expanded: HTMLElement | null = null;

    const collapse = () => {
      if (expanded === null) return;
      delete expanded.dataset.expanded;
      delete expanded.dataset.anchor;
      expanded = null;
    };
    const expand = (cell: HTMLElement) => {
      if (cell === expanded) return;
      collapse();
      cell.dataset.expanded = 'true';
      // 広げた高さが列の下端を超えるなら、下端に揃えて上へ広げる（右へは広げない。幅は列のまま）
      const column = cell.parentElement;
      if (column !== null && cell.offsetTop + cell.offsetHeight > column.clientHeight) {
        cell.dataset.anchor = 'bottom';
      }
      expanded = cell;
    };
    const cellOf = (target: EventTarget | null): HTMLElement | null =>
      target instanceof Element ? target.closest<HTMLElement>('[data-guide-cell]') : null;
    /**
     * 中身が収まっていない（つぶれたセル、または見えている中身がはみ出している）かを、広げる前に測る。
     *
     * @param cell 測るセル
     * @returns 収まっていなければtrue
     */
    const overflows = (cell: HTMLElement): boolean =>
      cell.dataset.guideTiny !== undefined ||
      cell.scrollHeight > cell.clientHeight + 1 ||
      cell.scrollWidth > cell.clientWidth + 1;

    // マウス：載せたら広げ、外れたら戻す。キーボードのフォーカスでも同じ
    const onOver = (event: MouseEvent) => {
      if (!mouse.matches) return;
      const cell = cellOf(event.target);
      if (cell === null) collapse();
      else expand(cell);
    };
    const onLeave = () => {
      if (mouse.matches) collapse();
    };
    const onFocusIn = (event: FocusEvent) => {
      const cell = cellOf(event.target);
      if (mouse.matches && cell !== null) expand(cell);
    };
    const onFocusOut = (event: FocusEvent) => {
      const cell = cellOf(event.target);
      if (mouse.matches && cell !== null && !cell.matches(':hover')) collapse();
    };

    // タッチ：中身が収まっていないセルは、1回目のタップで広げ（移動しない）、2回目で詳細を開く。
    // 別のセルや表の外をタップしたら閉じる。収まっているセルは、1回のタップで詳細を開く
    const onClick = (event: MouseEvent) => {
      if (!touch.matches) return;
      const cell = cellOf(event.target);
      if (cell === null || cell === expanded) {
        collapse();
        return;
      }
      if (overflows(cell)) {
        event.preventDefault();
        event.stopPropagation();
        expand(cell);
      } else {
        collapse();
      }
    };
    const onOutside = (event: MouseEvent) => {
      if (touch.matches && !scroller.contains(event.target as Node)) collapse();
    };

    scroller.addEventListener('mouseover', onOver);
    scroller.addEventListener('mouseleave', onLeave);
    scroller.addEventListener('focusin', onFocusIn);
    scroller.addEventListener('focusout', onFocusOut);
    // Reactのクリックより先に受けて、1回目のタップでは移動させない
    scroller.addEventListener('click', onClick, true);
    document.addEventListener('click', onOutside);
    return () => {
      collapse();
      scroller.removeEventListener('mouseover', onOver);
      scroller.removeEventListener('mouseleave', onLeave);
      scroller.removeEventListener('focusin', onFocusIn);
      scroller.removeEventListener('focusout', onFocusOut);
      scroller.removeEventListener('click', onClick, true);
      document.removeEventListener('click', onOutside);
    };
  }, [immersive]);

  // イマーシブ：選んでいる番組を金の枠が追い、下のバーに番組の内容を出す。DOMを直接書くのでReactは再描画しない。
  // ポインターは重ねる・キーボードはフォーカスで枠が移動する。タッチの端末は、1回目の選択で枠が移動し、2回目で詳細を開く
  useEffect(() => {
    const scroller = ref.current;
    if (scroller === null || !immersive) return;
    const body = scroller.querySelector<HTMLElement>('[data-guide-body]');
    const ring = scroller.querySelector<HTMLElement>('[data-guide-ring]');
    const band = document.querySelector<HTMLElement>('[data-guide-band]');
    if (body === null || ring === null) return;
    const touch = window.matchMedia('(hover: none)');
    let focused: HTMLElement | null = null;

    const cellOf = (target: EventTarget | null): HTMLElement | null =>
      target instanceof Element ? target.closest<HTMLElement>('[data-guide-cell]') : null;
    const focusCell = (cell: HTMLElement) => {
      if (cell === focused) return;
      const first = focused === null;
      focused = cell;
      const b = body.getBoundingClientRect();
      const c = cell.getBoundingClientRect();
      // 最初の1回は、左上から滑らせずに置く
      if (first) ring.dataset.glide = 'off';
      ring.style.width = `${c.width}px`;
      ring.style.height = `${c.height}px`;
      ring.style.transform = `translate(${c.left - b.left}px, ${c.top - b.top}px)`;
      ring.dataset.on = 'true';
      if (first) {
        ring.getBoundingClientRect(); // 値を読んで、transitionなしの配置を確定させる
        delete ring.dataset.glide;
      }
      if (band !== null) {
        band.dataset.active = 'true';
        const set = (key: string, value: string) => {
          const el = band.querySelector<HTMLElement>(`[data-band-${key}]`);
          if (el !== null) el.textContent = value;
        };
        set('meta', cell.dataset.cellMeta ?? '');
        set('title', cell.dataset.cellTitle ?? '');
        const bar = band.querySelector<HTMLElement>('[data-band-bar]');
        // 色のバーは、セルの背景に混ぜたジャンルの色（--tone）。ジャンルのないセルは枠の色
        if (bar !== null) {
          const tone = getComputedStyle(cell).getPropertyValue('--tone').trim();
          bar.style.background = tone === '' ? 'var(--color-border)' : tone;
        }
      }
    };

    const onOver = (event: MouseEvent) => {
      if (touch.matches) return;
      const cell = cellOf(event.target);
      if (cell !== null) focusCell(cell);
    };
    // キーボードのフォーカスのみ（押したときのフォーカスは、押す動きの側で扱う。タッチの1回目で開いてしまうため）
    const onFocusIn = (event: FocusEvent) => {
      const cell = cellOf(event.target);
      if (cell?.matches(':focus-visible') === true) focusCell(cell);
    };
    const onClick = (event: MouseEvent) => {
      if (!touch.matches) return;
      const cell = cellOf(event.target);
      if (cell === null) return;
      if (tapAction(focused?.dataset.program ?? null, cell.dataset.program ?? '') === 'focus') {
        event.preventDefault();
        event.stopPropagation();
        focusCell(cell);
      }
    };
    // 表の大きさが変わる（画面の回転、局の範囲の切り替え）と、枠の位置が合わなくなるので外す
    let width = body.clientWidth;
    const reset = () => {
      focused = null;
      delete ring.dataset.on;
      if (band !== null) delete band.dataset.active;
    };

    scroller.addEventListener('mouseover', onOver);
    scroller.addEventListener('focusin', onFocusIn);
    // Reactのクリックより先に受けて、1回目のタップでは移動させない
    scroller.addEventListener('click', onClick, true);
    const onResize = () => {
      // アドレスバーの出入りなど、幅が同じなら位置は変わらない
      if (body.clientWidth === width) return;
      width = body.clientWidth;
      reset();
    };
    window.addEventListener('resize', onResize);
    return () => {
      scroller.removeEventListener('mouseover', onOver);
      scroller.removeEventListener('focusin', onFocusIn);
      scroller.removeEventListener('click', onClick, true);
      window.removeEventListener('resize', onResize);
      reset();
    };
  }, [immersive]);

  return (
    <div
      ref={ref}
      className={styles.scroller}
      data-guide-scroller=""
      data-immersive={immersive ? '' : undefined}
      tabIndex={0}
      role="region"
      aria-label="番組表"
    >
      {children}
    </div>
  );
}

/** 表の中の「いま」の線。ブラウザの時計で30秒ごとに動かす。その日の外なら出さない */
export function NowLine({
  day,
}: {
  /** 表が表示している放送日。この日の外なら線を出さない */
  day: GuideDay;
}) {
  const [now, setNow] = useState<number | null>(null);
  // 初めの1回はここで合わせ、そのあとはページが見えている間だけ30秒おきに動かす（戻ったらすぐ合わせる）
  useEffect(() => {
    const update = () => {
      setNow(Date.now());
    };
    update();
  }, []);
  useLivePoll({
    intervalMs: 30_000,
    run: () => Promise.resolve<LiveResult<number>>({ kind: 'ok', data: Date.now() }),
    onData: setNow,
  });

  if (now === null) return null;
  const minutes = (now - dayStart(day).getTime()) / 60_000;
  if (minutes < 0 || minutes >= MINUTES_PER_DAY) return null;
  return (
    <div
      className={styles.nowLine}
      style={{ top: `calc(var(--guide-hour-px) / 60 * ${minutes.toFixed(2)})` }}
      aria-hidden="true"
    />
  );
}
