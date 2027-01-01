/**
 * 上のヘッダーの全録の状態のアイコン（`StatusBell`）。
 *
 * 異常があれば赤い点を付け、押すと状態の要約のポップオーバーを開く。状態は`GET /api/status/summary`から読み、
 * 同じ画面に複数あるアイコンで、読み込みと間隔のタイマーを共有する。
 *
 * @see docs/design/home.md §3.2
 * @module
 */

'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import {
  type HomeStatus,
  STATUS_BELL_LABEL,
  STATUS_BELL_LABEL_ALERT,
  STATUS_LINK_LABEL,
  STATUS_LINK_LABEL_ALERT,
  STATUS_POPOVER_LABEL,
  dismissibleKeys,
} from '../lib/home-messages';
import { UPDATE_RUNNING_NOTICE, noticeDismissAria } from '../lib/release-messages';
import {
  STATUS_CHANGED_EVENT,
  STATUS_POLL_MS,
  hasStatusAlert,
  nextStatus,
} from '../lib/status-bell';
import { DismissAlertButton } from './DismissAlertButton';

type StatusListener = (fetched: HomeStatus | null) => void;

// 同じ画面にアイコンが2つある（PCの共通のヘッダーとスマホのホームの上のバー）ので、読み込みと間隔のタイマーは全部のアイコンで1つにする
const listeners = new Set<StatusListener>();
let latest: HomeStatus | null = null;
let stopShared: (() => void) | null = null;

async function loadShared(): Promise<void> {
  let fetched: HomeStatus | null = null;
  try {
    const response = await fetch('/api/status/summary', { cache: 'no-store' });
    if (response.ok) fetched = (await response.json()) as HomeStatus;
  } catch {
    // 読めなかったときは前の状態のままにする
  }
  latest = nextStatus(latest, fetched);
  for (const listener of listeners) listener(fetched);
}

/**
 * 全録の状態の読み直しを受け取る。読み込みと間隔のタイマーは、受け取る部品の全部で1つ
 *
 * @param listener - 読み直すたびに呼ぶ関数。読めなかったときはnullを渡す
 * @returns 受け取りをやめる関数
 */
export function subscribeStatus(listener: StatusListener): () => void {
  listeners.add(listener);
  if (latest !== null) listener(latest);
  if (stopShared === null) {
    const loadIfVisible = () => {
      if (document.visibilityState !== 'hidden') void loadShared();
    };
    const onChanged = () => {
      void loadShared();
    };
    loadIfVisible();
    const timer = setInterval(loadIfVisible, STATUS_POLL_MS);
    document.addEventListener('visibilitychange', loadIfVisible);
    window.addEventListener(STATUS_CHANGED_EVENT, onChanged);
    stopShared = () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', loadIfVisible);
      window.removeEventListener(STATUS_CHANGED_EVENT, onChanged);
    };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      stopShared?.();
      stopShared = null;
    }
  };
}

/**
 * 全録の状態のアイコン。異常があれば赤い点を付け、押すと要約のポップオーバーを開く。
 * 状態は一定の間隔で読み直す（画面が隠れている間は読まない）。
 * ヘッダー（PC）とイマーシブのヘッダーで使う。
 */
export function StatusBell() {
  const [status, setStatus] = useState<HomeStatus | null>(null);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(
    () =>
      subscribeStatus((fetched) => {
        setStatus((prev) => nextStatus(prev, fetched));
      }),
    [],
  );

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const alert = hasStatusAlert(status);
  const dismissKeys = status === null ? [] : dismissibleKeys(status);

  return (
    <div ref={root} className="relative">
      <button
        ref={button}
        type="button"
        aria-label={alert ? STATUS_BELL_LABEL_ALERT : STATUS_BELL_LABEL}
        title={STATUS_BELL_LABEL}
        aria-expanded={open}
        onClick={() => {
          // 開いた直後に1回読む（間隔の合間でも最新を見せる）
          if (!open) void loadShared();
          setOpen(!open);
        }}
        className="relative inline-flex size-11 cursor-pointer items-center justify-center rounded-full border-none bg-transparent p-0 text-text hover:bg-band focus-visible:outline-2 focus-visible:outline-focus"
      >
        <svg
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 9a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4S6 14 6 9z" />
          <path d="M10 19a2 2 0 0 0 4 0" />
        </svg>
        {alert ? (
          <span
            aria-hidden="true"
            className="absolute top-2 right-2 size-2 rounded-full bg-danger ring-2 ring-surface"
          />
        ) : null}
      </button>
      {open ? (
        <div
          role="dialog"
          aria-label={STATUS_POPOVER_LABEL}
          className="absolute top-full right-0 z-40 mt-1 flex w-90 max-w-[calc(100vw-32px)] flex-col gap-3 rounded-card border border-border-soft bg-surface p-4 text-body shadow-[0_8px_24px_rgb(0_0_0/18%)]"
        >
          {status === null ? null : (
            <>
              {alert ? (
                <p role="alert" className="m-0 rounded-control bg-danger-bg p-3 text-danger">
                  {status.alerts.join(' ')}
                </p>
              ) : null}
              <dl className="m-0 flex flex-col gap-2">
                {status.items.map((item) => (
                  <div key={item.label} className="flex justify-between gap-4">
                    <dt className="text-sub">{item.label}</dt>
                    <dd className="m-0 font-bold text-text">{item.value}</dd>
                  </div>
                ))}
              </dl>
              {status.updating ? (
                <p role="status" className="m-0">
                  {UPDATE_RUNNING_NOTICE}
                </p>
              ) : null}
              {status.notices.map((notice) => (
                <div
                  key={notice.key}
                  role={notice.tone === 'danger' ? 'alert' : undefined}
                  className={`m-0 flex flex-wrap items-center gap-x-3 gap-y-1 ${
                    notice.tone === 'danger' ? 'rounded-control bg-danger-bg p-3 text-danger' : ''
                  }`}
                >
                  <span>{notice.text}</span>
                  <Link
                    href={notice.href}
                    onClick={() => {
                      setOpen(false);
                    }}
                    className={`font-bold ${notice.tone === 'danger' ? 'text-danger' : 'text-link'}`}
                  >
                    {notice.linkLabel}
                  </Link>
                  {notice.key.startsWith('update:') ? (
                    <DismissAlertButton
                      keys={[notice.key]}
                      ariaLabel={noticeDismissAria(notice.key)}
                      onDone={() => {
                        button.current?.focus();
                      }}
                    />
                  ) : null}
                </div>
              ))}
              {dismissKeys.length > 0 ? (
                <DismissAlertButton
                  keys={dismissKeys}
                  onDone={() => {
                    // 押したボタンは消えるので、フォーカスをアイコンに戻す（読み直しはイベントで行う）
                    button.current?.focus();
                  }}
                />
              ) : null}
            </>
          )}
          <Link
            href={status?.href ?? '/status'}
            onClick={() => {
              setOpen(false);
            }}
            className="font-bold text-link"
          >
            {alert ? STATUS_LINK_LABEL_ALERT : STATUS_LINK_LABEL}
          </Link>
        </div>
      ) : null}
    </div>
  );
}
